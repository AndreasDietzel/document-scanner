/**
 * iCloud Drive Support
 * Lädt ausgelagerte (nicht lokal vorhandene) iCloud-Dateien bei Bedarf herunter,
 * bevor sie gescannt werden.
 *
 * macOS kennt zwei Formen ausgelagerter Dateien:
 *  - Dataless-Dateien (APFS-Flag SF_DATALESS, macOS 12+): Datei ist mit Originalnamen sichtbar,
 *    der Inhalt fehlt lokal.
 *  - Platzhalter ".Name.pdf.icloud" (ältere macOS-Versionen / manche Ordner).
 */

import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';

const SF_DATALESS = 0x40000000;
const POLL_INTERVAL_MS = 500;
export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 120_000;

export interface ICloudResult {
  /** Pfad der (jetzt lokal vorhandenen) Datei – kann vom Eingabepfad abweichen (.icloud-Platzhalter) */
  path: string;
  /** true, wenn die Datei erst heruntergeladen werden musste */
  downloaded: boolean;
  /** Fehlermeldung, falls der Download scheiterte oder ein Timeout eintrat */
  error?: string;
}

/**
 * Bildet einen ".Name.ext.icloud"-Platzhalterpfad auf den echten Dateipfad ab.
 * Gibt null zurück, wenn der Pfad kein Platzhalter ist.
 */
export function resolvePlaceholderPath(filePath: string): string | null {
  const base = path.basename(filePath);
  const match = base.match(/^\.(.+)\.icloud$/);
  if (!match) return null;
  return path.join(path.dirname(filePath), match[1]);
}

/** Pfad des Platzhalters ".Name.ext.icloud" zu einem echten Dateipfad. */
function placeholderFor(filePath: string): string {
  return path.join(path.dirname(filePath), `.${path.basename(filePath)}.icloud`);
}

/** Prüft das APFS-Flag SF_DATALESS (Inhalt liegt nur in iCloud). */
export function isDataless(filePath: string): boolean {
  try {
    const out = execFileSync('/usr/bin/stat', ['-f', '%f', filePath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const flags = parseInt(out, 10);
    return Number.isFinite(flags) && (flags & SF_DATALESS) !== 0;
  } catch {
    return false;
  }
}

/** Liegt die Datei in iCloud Drive (inkl. App-Containern)? */
export function isInICloud(filePath: string): boolean {
  const home = process.env.HOME || '';
  return path.resolve(filePath).startsWith(path.join(home, 'Library', 'Mobile Documents') + path.sep);
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Stellt sicher, dass die Datei lokal verfügbar ist. Lädt sie bei Bedarf aus iCloud.
 * Lokale Dateien werden unverändert und ohne Verzögerung durchgereicht.
 */
export async function ensureLocalFile(
  filePath: string,
  timeoutMs: number = DEFAULT_DOWNLOAD_TIMEOUT_MS
): Promise<ICloudResult> {
  // Fall 1: Aufruf mit dem .icloud-Platzhalter selbst
  const realPath = resolvePlaceholderPath(filePath) ?? filePath;
  const placeholder = placeholderFor(realPath);

  const placeholderExists = fs.existsSync(placeholder);
  const dataless = fs.existsSync(realPath) && isDataless(realPath);

  if (!placeholderExists && !dataless) {
    return { path: realPath, downloaded: false };
  }

  // brctl stößt den Download an und kehrt sofort zurück
  try {
    execFileSync('/usr/bin/brctl', ['download', placeholderExists ? placeholder : realPath], {
      stdio: 'ignore',
      timeout: 30_000,
    });
  } catch (error) {
    return { path: realPath, downloaded: false, error: `iCloud-Download konnte nicht gestartet werden: ${(error as Error).message}` };
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(realPath) && !isDataless(realPath) && !fs.existsSync(placeholder)) {
      return { path: realPath, downloaded: true };
    }
    await sleep(POLL_INTERVAL_MS);
  }

  return {
    path: realPath,
    downloaded: false,
    error: `iCloud-Download Timeout nach ${Math.round(timeoutMs / 1000)}s (Internet/iCloud prüfen)`,
  };
}

/** Another program's settings file, where Kvali adds or takes out an entry of its own. */
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { writeFileSafely } from '../util/files.ts';

export type Json = Record<string, any>;

export const isRecord = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);

/** The settings and their text; `text` is missing when there is no file yet. A file that is not plain JSON is an error. */
export async function readSettingsFile(file: string): Promise<{ text?: string; json: Json }> {
  let text: string;
  try {
    text = await fsp.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { json: {} };
    throw err;
  }
  if (!text.trim()) return { text, json: {} };
  try {
    const v = JSON.parse(text) as unknown;
    if (!isRecord(v)) throw new Error('not an object');
    return { text, json: v };
  } catch (err) {
    // Gemini CLI and Qwen Code allow comments in their settings; writing them back would lose them.
    throw new Error(`${file} is not plain JSON (${(err as Error).message}), so Kvali will not write to it.`);
  }
}

const backupOf = (file: string): string => `${file}.kvali-backup`;
const jsonText = (settings: Json): string => `${JSON.stringify(settings, null, 2)}\n`;

/** Writes the settings with Kvali's entry in them; the text they had before is kept beside them. */
export async function writeSettingsText(file: string, before: string | undefined, text: string): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  // The settings can hold keys: the copy of them is for their owner only.
  if (before !== undefined) await writeFileSafely(backupOf(file), before, 0o600);
  await writeFileSafely(file, text);
}

/** Writes the settings with Kvali's entry taken out, and drops the copy. A file left empty goes with it. */
export async function restoreSettingsText(file: string, text: string): Promise<void> {
  if (text.trim()) await writeFileSafely(file, text);
  else await fsp.rm(file, { force: true });
  await fsp.rm(backupOf(file), { force: true });
}

export const writeSettingsFile = (file: string, before: string | undefined, settings: Json): Promise<void> => writeSettingsText(file, before, jsonText(settings));

export const restoreSettingsFile = (file: string, settings: Json): Promise<void> => restoreSettingsText(file, Object.keys(settings).length ? jsonText(settings) : '');

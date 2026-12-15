import type { CollectorPort } from './port.ts';

/**
 * Replaces a file whole through a temporary file named for the writer, so a
 * reader never sees half of it and two writers never share the temporary.
 */
export async function replaceFile(
    port: CollectorPort,
    path: string,
    text: string,
    writer: string,
): Promise<void> {
    const temporary = `${path}.${writer.replace(/[^A-Za-z0-9_-]/g, '_')}.tmp`;
    await port.write(temporary, text);
    await port.rename(temporary, path);
}

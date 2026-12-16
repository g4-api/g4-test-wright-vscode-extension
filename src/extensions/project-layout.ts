/*
 * Project layout helpers that need no VS Code: the manifest, the engine address, the reports folder, and the run and
 * file names a run writes.
 *
 * The extension reaches them through Utilities, which supplies the open workspace folder; the exported bot runner
 * (src/runner) calls them directly with the folders its export names, so both read a project the same way.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { JsonReader } from './json-reader';

// The engine address a project without a g4Server section uses: the sandbox default.
const DEFAULT_ENGINE_ENDPOINT = 'http://localhost:9944';

// A name made of dots only, which names the folder itself (.) or its parent (..) instead of a new file or folder.
// Linear: anchored, one character with a single quantifier.
const DOTS_ONLY_PATTERN = /^\.+$/;

// Characters that cannot appear in a Windows or POSIX file name.
// Linear: one character class with a single quantifier.
const FORBIDDEN_FILE_NAME_PATTERN = /[\\/:*?"<>|]+/g;

// The file that marks a G4 project folder.
const MANIFEST_FILE_NAME = 'manifest.json';

/**
 * Static helpers that read a G4 project from the file system, with no VS Code dependency.
 */
export class ProjectLayout {
    /**
     * Encodes UTF-8 text as Base64.
     *
     * @param text - The text to encode.
     * @returns The Base64 text.
     */
    public static convertToBase64(text: string): string {
        return Buffer.from(text, 'utf8').toString('base64');
    }

    /**
     * Returns the G4 engine address of a manifest (`<schema>://<host>:<port>`).
     *
     * @remarks
     * Falls back to `http://localhost:9944`, the sandbox default, when the manifest is missing or has no g4Server
     * section with a host.
     *
     * @param manifest - The parsed project manifest, or null.
     * @returns The engine base URL without a trailing slash.
     */
    public static getEngineEndpoint(manifest: any): string {
        // Use the sandbox default when the manifest names no server host.
        const server = manifest?.g4Server;
        const isServer = server !== undefined && server !== null && typeof server === 'object';

        if (!isServer || !server.host) {
            return DEFAULT_ENGINE_ENDPOINT;
        }

        // Compose the address from the parts the manifest gives; the port is optional.
        const schema = server.schema || 'http';
        const port = server.port ? `:${server.port}` : '';

        return `${schema}://${server.host}${port}`;
    }

    /**
     * Returns the G4 project folder of an open folder: the folder that holds manifest.json.
     *
     * @remarks
     * Follows the G4 Studio convention: when the folder is the project's `src` folder the manifest is directly under
     * it, otherwise it is under `<folder>/src`. When neither holds a manifest, the folder itself is the project folder.
     *
     * @param folderPath - The open folder, or an empty string.
     * @returns The absolute path, or an empty string when no folder was given.
     */
    public static getProjectFolder(folderPath: string): string {
        // Nothing is open, so there is no project.
        if (folderPath === '') {
            return '';
        }

        // Prefer the folder itself; step into src only when the manifest is there and not here.
        const nestedFolder = path.join(folderPath, 'src');
        const isNestedProject = !fs.existsSync(path.join(folderPath, MANIFEST_FILE_NAME))
            && fs.existsSync(path.join(nestedFolder, MANIFEST_FILE_NAME));

        return isNestedProject ? nestedFolder : folderPath;
    }

    /**
     * Returns the root folder that holds the run folders: `<reportsFolder>/reports`.
     *
     * @remarks
     * `reportsFolder` comes from the manifest's clientReportSettings and is resolved against the project folder
     * ("." by default), the same place G4 Studio saves its .g4rpt files.
     *
     * @param projectFolder - The project folder, or an empty string.
     * @param manifest - The parsed project manifest, or null.
     * @returns The absolute path, or an empty string when no project folder was given.
     */
    public static getReportsFolder(projectFolder: string, manifest: any): string {
        // Without a project there is no place to resolve the reports folder against.
        if (projectFolder === '') {
            return '';
        }

        // Resolve the configured parent folder against the project, so a relative setting stays inside it.
        const reportsParent = manifest?.settings?.clientReportSettings?.reportsFolder || '.';

        return path.resolve(projectFolder, reportsParent, 'reports');
    }

    /**
     * Builds a run folder name from a date: `yyyyMMdd-HHmmss`, the naming of G4 Studio reports and autonomous runs.
     *
     * @param date - The run start time.
     * @returns The run name.
     */
    public static newRunName(date: Date): string {
        // Local time, sortable and readable; the caller adds -2, -3... when two runs start in the same second.
        const convertToTwoDigitText = (value: number): string => `${value}`.padStart(2, '0');
        const month = convertToTwoDigitText(date.getMonth() + 1);
        const day = convertToTwoDigitText(date.getDate());
        const hours = convertToTwoDigitText(date.getHours());
        const minutes = convertToTwoDigitText(date.getMinutes());
        const seconds = convertToTwoDigitText(date.getSeconds());

        return `${date.getFullYear()}${month}${day}-${hours}${minutes}${seconds}`;
    }

    /**
     * Makes text safe to use as a file name.
     *
     * @param text - The candidate name.
     * @returns The name with forbidden characters replaced by an underscore; a name made of dots only becomes an
     * underscore, so it never names the folder itself or its parent.
     */
    public static newSafeFileName(text: string): string {
        const safeName = text.replaceAll(FORBIDDEN_FILE_NAME_PATTERN, '_').trim();

        // Refuse the names a path reads as a folder that already exists: empty, '.', and '..'.
        if (safeName === '') {
            return 'unnamed';
        }

        return DOTS_ONLY_PATTERN.test(safeName) ? '_' : safeName;
    }

    /**
     * Reads and parses the manifest.json of a project folder.
     *
     * @param projectFolder - The project folder, or an empty string.
     * @returns The parsed manifest, or null when it is missing or invalid.
     */
    public static readManifest(projectFolder: string): any {
        // Without a project there is no manifest to read.
        if (projectFolder === '') {
            return null;
        }

        // A missing or invalid manifest reads as no manifest, so callers fall back to their defaults.
        try {
            return JsonReader.convertFromText(fs.readFileSync(path.join(projectFolder, MANIFEST_FILE_NAME), 'utf8'));
        } catch {
            return null;
        }
    }

    /**
     * Tests whether a name is made of dots only ('.', '..'), which a path reads as the folder itself or its parent.
     *
     * @param name - The candidate file or folder name.
     * @returns True for a dots-only name; newSafeFileName maps such a name to an underscore.
     */
    public static testDotsOnlyName(name: string): boolean {
        return DOTS_ONLY_PATTERN.test(name);
    }
}

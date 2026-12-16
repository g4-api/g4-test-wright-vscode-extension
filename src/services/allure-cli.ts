/*
 * Runs the Allure 3 CLI `generate` command and air-gaps the report it writes, with no VS Code dependency.
 *
 * The extension runs the CLI bundled with it on VS Code's own Node runtime; the exported bot runner runs the CLI that
 * ships in the sandbox Node folder on the sandbox Node. Both get the same report: Test Wright's categories, and pages
 * that never reach another host.
 *
 * Air gap: the generated pages lose Allure's Google Analytics tag and get a Content Security Policy and a link guard
 * first in <head>, so a report never reaches another host, even when a later Allure version adds a remote call.
 *
 * RESOURCES:
 * Allure 3 CLI: https://allurereport.org/docs/v3/
 */
import * as childProcess from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { ALLURE_CATEGORIES } from './allure-converter';

// Upper bound for one report generation.
const GENERATE_TIMEOUT_MILLISECONDS = 5 * 60 * 1000;

/**
 * Content Security Policy of every Allure report page (air gap).
 *
 * @remarks
 * The report loads only from its own origin: scripts, styles, data, fonts, images, and frames. The browser refuses any
 * other host, so nothing leaves the machine. Inline code is the report's own start-up script; data: and blob: hold its
 * icons and attachments, and a single-file report reads its embedded data through them, so connect-src allows them
 * too: neither leaves the machine. The extension's report server sends the same policy as a header.
 */
export const ALLURE_CONTENT_SECURITY_POLICY = [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self' data: blob:",
    "connect-src 'self' data: blob:",
    "frame-src 'self' data: blob:",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'none'"
].join('; ');

// Marks the air-gap block written into a report page.
const AIRGAP_MARKER = 'data-g4-airgap';

// Runs first in every report page, because the policy above cannot stop a navigation: a link to
// another host does nothing when clicked, and window.open opens only an address of the report's own
// origin. A blank window is refused too: Allure's Playwright trace viewer opens one, sends it to
// https://trace.playwright.dev and posts the trace to it. Allure's other links are the "Powered by"
// footer and links from results; Test Wright results carry no links. Downloads use blob: addresses
// of the report's own origin and stay allowed.
const AIRGAP_SCRIPT = `
(() => {
    const isLocal = (address) => {
        try {
            const text = String(address ?? '').trim();
            const target = new URL(text, location.href);
            const isPage = target.protocol === 'http:' || target.protocol === 'https:';
            const isBlob = target.protocol === 'blob:';
            return text !== '' && (isPage || isBlob) && new URL(target.href.replace(/^blob:/, '')).origin === location.origin;
        } catch {
            return false;
        }
    };
    const stopExternalLink = (event) => {
        const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null;
        if (anchor !== null && !isLocal(anchor.href)) {
            event.preventDefault();
            event.stopImmediatePropagation();
        }
    };
    document.addEventListener('click', stopExternalLink, true);
    document.addEventListener('auxclick', stopExternalLink, true);
    const openWindow = window.open.bind(window);
    window.open = (address, ...rest) => isLocal(address) ? openWindow(address, ...rest) : null;
})();
`;

// The name of the Allure 3 config file written for a generation.
const CONFIG_FILE_NAME = 'allurerc.json';

/**
 * Generates air-gapped Allure 3 reports through the Allure CLI.
 */
export class AllureCli {
    /**
     * Runs the Allure 3 CLI `generate` command, then air-gaps the report pages.
     *
     * @remarks
     * A report whose pages cannot be air-gapped is reported as failed, so it is never opened.
     *
     * @param options - The CLI to run, the results to read, and the report to write.
     * @returns Null on success, or the error text.
     */
    public static async generateReport(options: GenerateReportOptions): Promise<string | null> {
        // Compose the generate call: every results folder, the output folder, the title, and the config.
        const { cliPath, configPath, outputFolder, reportName, resultsFolders } = options;
        const argumentsList = [cliPath, 'generate', ...resultsFolders, '--output', outputFolder, '--name', reportName, '--config', configPath];

        // Run the CLI, and stop at its error, so a half-written report is never air-gapped and opened.
        const error = await AllureCli.invokeCli(options, argumentsList);

        if (error !== null) {
            return error;
        }

        // Air-gap the pages the CLI wrote.
        return AllureCli.updateReportPages(outputFolder);
    }

    /**
     * Writes the Allure 3 config with Test Wright's categories into a folder.
     *
     * @remarks
     * Allure 3's report reads categories from its config, not from categories.json in the results. A single-file
     * report embeds its data in index.html, so it opens straight from the disk in any browser; the extension serves
     * its reports from a local server and keeps the default layout.
     *
     * @param folderPath - The folder to write allurerc.json into (created when missing).
     * @param isSingleFile - True to write the whole report into one index.html.
     * @returns The config file path.
     */
    public static async writeConfig(folderPath: string, isSingleFile: boolean): Promise<string> {
        // Add the single-file option of the default (awesome) report only when it is asked for.
        const configPath = path.join(folderPath, CONFIG_FILE_NAME);
        const singleFileConfig = { plugins: { awesome: { options: { singleFile: true } } } };
        const config = isSingleFile
            ? { categories: ALLURE_CATEGORIES, ...singleFileConfig }
            : { categories: ALLURE_CATEGORIES };

        // Write the config, creating its folder first.
        await fs.mkdir(folderPath, { recursive: true });
        await fs.writeFile(configPath, JSON.stringify(config, null, 2), 'utf8');

        return configPath;
    }

    // Air-gaps one report page: drops every script that loads from, or reports to, another host
    // (Allure's Google Analytics tag and its gtag set-up), and writes the policy and the link guard
    // first in <head>, so they apply before any other script runs. Returns null when the page has no
    // <head> to write them into.
    private static convertToAirgappedHtml(html: string): string | null {
        // Keep the report's own scripts and drop the remote ones; plain text search, no regex.
        const parts: string[] = [];
        let position = 0;

        while (position < html.length) {
            const start = html.indexOf('<script', position);

            if (start === -1) {
                parts.push(html.slice(position));
                break;
            }

            const closing = html.indexOf('</script>', start);
            const end = closing === -1 ? html.length : closing + '</script>'.length;
            const block = html.slice(start, end);

            parts.push(html.slice(position, start));

            if (!AllureCli.testRemoteScript(block)) {
                parts.push(block);
            }

            position = end;
        }

        // Write the policy and the link guard right after <head>.
        const page = parts.join('');
        const head = /<head(?:\s[^>]*)?>/i.exec(page);

        if (head === null) {
            return null;
        }

        const airgap = `\n    <meta http-equiv="Content-Security-Policy" content="${ALLURE_CONTENT_SECURITY_POLICY}" ${AIRGAP_MARKER}>`
            + `\n    <script ${AIRGAP_MARKER}>${AIRGAP_SCRIPT}</script>`;
        const insertAt = head.index + head[0].length;

        return page.slice(0, insertAt) + airgap + page.slice(insertAt);
    }

    // Runs the Allure CLI on the given Node runtime; resolves null on success, or the error text. The
    // CLI's output goes to the caller's writer, and a generation that outlives the timeout is killed.
    private static invokeCli(options: GenerateReportOptions, argumentsList: string[]): Promise<string | null> {
        return new Promise((resolve) => {
            // Start the CLI beside the output folder, with no colors in its output.
            const output: string[] = [];
            const child = childProcess.spawn(options.nodePath, argumentsList, {
                cwd: path.dirname(options.outputFolder),
                env: { ...process.env, ...options.environment, NO_COLOR: '1' },
                windowsHide: true
            });
            const timer = setTimeout(() => child.kill(), GENERATE_TIMEOUT_MILLISECONDS);

            // Collect the CLI output, for the caller's log and for the error text.
            child.stdout.on('data', (chunk) => output.push(`${chunk}`));
            child.stderr.on('data', (chunk) => output.push(`${chunk}`));

            // A CLI that cannot start ends the generation with the reason.
            child.on('error', (error) => {
                clearTimeout(timer);
                resolve(`The Allure CLI could not start: ${error.message}`);
            });

            // Report the output, then the exit code: zero is a report, anything else is the last output lines.
            child.on('close', (code) => {
                clearTimeout(timer);

                const text = output.join('').trim();

                if (text !== '') {
                    options.writeOutput(`allure generate: ${text}`);
                }

                resolve(code === 0 ? null : `Allure generate exited with code ${code}: ${text.split('\n').slice(-3).join(' ')}`);
            });
        });
    }

    // True when a script block loads code from another host (src with a scheme and //, or just //),
    // or is Google Analytics set-up code (gtag calls; report data is Base64 and never holds them).
    private static testRemoteScript(block: string): boolean {
        const openingTag = block.slice(0, block.indexOf('>') + 1).toLowerCase();
        const isRemoteSource = /\ssrc\s*=\s*["']?(?:[a-z][a-z0-9+.-]*:)?\/\//.exec(openingTag) !== null;
        const isAnalytics = block.includes('googletagmanager') || block.includes('gtag(');

        return isRemoteSource || isAnalytics;
    }

    // Air-gaps every HTML page of a generated report (index.html, and awesome/index.html when Allure
    // writes one). Returns null on success, or the error text when a page cannot be air-gapped.
    private static async updateReportPages(outputFolder: string): Promise<string | null> {
        // Find the pages in every subfolder, so no page of the report is served unchanged.
        const entries = await fs.readdir(outputFolder, { recursive: true });
        const pages = entries.filter((entry) => entry.toLowerCase().endsWith('.html'));

        // Rewrite each page in place; one page without <head> stops the report from opening.
        for (const page of pages) {
            const pagePath = path.join(outputFolder, page);
            const html = await fs.readFile(pagePath, 'utf8');

            // A page written by an earlier run of this method already holds the air gap.
            if (html.includes(AIRGAP_MARKER)) {
                continue;
            }

            const airgappedHtml = AllureCli.convertToAirgappedHtml(html);

            if (airgappedHtml === null) {
                return `The Allure report page ${page} has no <head>, so it cannot be kept off the network; the report was not opened.`;
            }

            await fs.writeFile(pagePath, airgappedHtml, 'utf8');
        }

        return null;
    }
}

// Compile-time contracts stay after the executable code, interfaces precede type aliases, and
// local dependency chains take priority over A-Z sorting.

/**
 * Inputs of one Allure report generation.
 */
export interface GenerateReportOptions {
    /** The Allure 3 CLI entry file (node_modules/allure/cli.js). */
    cliPath: string;

    /** The Allure config file, from AllureCli.writeConfig. */
    configPath: string;

    /** Extra environment variables of the CLI process, such as ELECTRON_RUN_AS_NODE for VS Code's runtime. */
    environment: Record<string, string>;

    /** The Node runtime that runs the CLI. */
    nodePath: string;

    /** The report folder to write (replaced). */
    outputFolder: string;

    /** The report title. */
    reportName: string;

    /** The results folders to read. */
    resultsFolders: string[];

    /** Receives the CLI output once the CLI has ended, for the caller's log. */
    writeOutput: (text: string) => void;
}

//@ts-check

import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ESM replacement for CommonJS __dirname.
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** @typedef {import('webpack').Configuration} WebpackConfig **/

/** @type WebpackConfig */
const extensionConfig = {
    target: 'node',

    // Keep output close to source for easier debugging.
    mode: 'none',

    // Entry points: the extension, and the bot runner the Export as Script command copies into every export. The
    // runner never imports vscode, so it runs on plain Node.
    entry: {
        extension: './src/extension.ts',
        'g4-bot-runner': './src/runner/g4-bot-runner.ts'
    },

    output: {
        // package.json points to ./dist/extension.js; exports copy ./dist/g4-bot-runner.js
        path: path.resolve(__dirname, 'dist'),
        filename: '[name].js',
        libraryTarget: 'commonjs2',

        // Makes source-map paths easier for VS Code to resolve.
        devtoolModuleFilenameTemplate: '../[resource-path]',

        // Cleans stale bundle/map files before each build.
        clean: true
    },

    externalsPresets: {
        node: true
    },

    externals: {
        // VS Code host module.
        vscode: 'commonjs vscode'
    },

    resolve: {
        extensions: ['.ts', '.js']
    },

    module: {
        rules: [
            {
                test: /\.ts$/,
                exclude: /node_modules/,
                use: [
                    {
                        loader: 'ts-loader'
                    }
                ]
            }
        ]
    },

    // Better for debugging than nosources-source-map.
    // The package script overrides this for production:
    // webpack --mode production --devtool hidden-source-map
    devtool: 'source-map',

    infrastructureLogging: {
        level: 'log'
    }
};

export default [extensionConfig];

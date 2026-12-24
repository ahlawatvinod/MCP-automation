#!/usr/bin/env node
export type CliConfig = {
    collector: string;
    dataDir?: string;
};
export declare function main(argv: string[], cwd?: string): Promise<number>;

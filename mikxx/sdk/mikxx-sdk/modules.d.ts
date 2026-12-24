export type ModuleDefinition = {
    moduleId: string;
    label: string;
    group: string;
    level: 1 | 2 | 3;
};
export declare const moduleCatalogue: ModuleDefinition[];
export declare const moduleIds: string[];
/** The catalogue entry, or a generic one for a module added after this SDK version. */
export declare function moduleInfo(moduleId: string, label?: string): ModuleDefinition;

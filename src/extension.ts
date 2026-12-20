import { readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { ExtensionContext, GlobPattern, Uri } from "vscode";
import { Disposable, commands, extensions, window, workspace } from "vscode";

const debounceWithDoubleTimeIfLastCallNear = <Args extends unknown[]>(
  func: (...args: Args) => void,
  wait: number,
): ((...args: Args) => void) => {
  let timeout: NodeJS.Timeout | undefined;
  let lastCallTime: number | undefined;
  const maxWait = wait * 2;

  return (...args) => {
    const later = (): void => {
      timeout = undefined;
      lastCallTime = Date.now();
      func(...args);
    };

    if (timeout) {
      clearTimeout(timeout);
    }

    const now = Date.now();
    const timeSinceLastCall = lastCallTime ? now - lastCallTime : null;

    timeout =
      timeSinceLastCall && timeSinceLastCall >= maxWait
        ? setTimeout(later, wait * 2)
        : setTimeout(later, wait);
  };
};

type WatcherKey =
  | "Shared"
  | "Typescript"
  | "ESLint"
  | "Oxlint"
  | "Oxfmt"
  | "TSGo";
type MonitorMode = true | "auto-detect" | false;

interface ConfigProperties {
  monitorFilesForTypescript: MonitorMode;
  monitorFilesForESLint: MonitorMode;
  monitorFilesForOxlint: MonitorMode;
  monitorFilesForOxfmt: MonitorMode;
  monitorFilesForTSGo: MonitorMode;
  fileGlobForShared: GlobPattern[];
  fileGlobForTypescript: GlobPattern[];
  fileGlobForESLint: GlobPattern[];
  fileGlobForOxlint: GlobPattern[];
  fileGlobForOxfmt: GlobPattern[];
  fileGlobForTSGo: GlobPattern[];
  showRestartNotificationForTypescript: boolean;
  showRestartNotificationForESLint: boolean;
  showRestartNotificationForOxlint: boolean;
  showRestartNotificationForOxfmt: boolean;
  showRestartNotificationForTSGo: boolean;
}

type MonitorKey = Extract<keyof ConfigProperties, `monitorFilesFor${string}`>;
type NotificationKey = Extract<
  keyof ConfigProperties,
  `showRestartNotificationFor${string}`
>;

const TS_EXT_ID = "vscode.typescript-language-features";
const ESLINT_EXT_ID = "dbaeumer.vscode-eslint";
const OXC_EXT_ID = "oxc.oxc-vscode";
const TSGO_EXT_ID = "TypeScriptTeam.native-preview";
const THIS_EXT_NAME = "vscode-auto-restart-linters";
const THIS_EXT_ID = `chrp.${THIS_EXT_NAME}`;
const THIS_EXT_CONFIG_PREFIX = "autoRestart"; // i.e. Configuration `section`

const OXLINT_LSP_MIN_VERSION = "1.29.0";
const OXLINT_TSCONFIG_WATCH_MIN_VERSION = "1.33.0";
const OXFMT_LSP_MIN_VERSION = "0.15.0";
const OXFMT_EDITORCONFIG_WATCH_MIN_VERSION = "0.24.0";
const OXFMT_PRETTIERIGNORE_WATCH_MIN_VERSION = "0.72.0";
// Snapshot LSP, microsoft/typescript-go#1505
const TSGO_SNAPSHOT_LSP_DATE = "20250822";

let sharedWatcher: Disposable | undefined;
let tsWatcher: Disposable | undefined;
let eslintWatcher: Disposable | undefined;
let oxlintWatcher: Disposable | undefined;
let oxfmtWatcher: Disposable | undefined;
let tsgoWatcher: Disposable | undefined;

// ===== Utils =====

const getConfig = <K extends keyof ConfigProperties>(
  property: K,
): ConfigProperties[K] =>
  workspace.getConfiguration(THIS_EXT_CONFIG_PREFIX).get(property)!;

interface RestartOptions {
  extId: string;
  monitorKey: MonitorKey;
  command: string;
  notificationKey: NotificationKey;
  label: string;
}

const makeRestartFn =
  ({ extId, monitorKey, command, notificationKey, label }: RestartOptions) =>
  (): void => {
    const mode = getConfig(monitorKey);
    if (!mode) return;
    const ext = extensions.getExtension(extId);
    if (!ext?.isActive) {
      if (mode === true) {
        window.showWarningMessage(
          `${label} extension is not installed or not active.`,
        );
      }
      return;
    }
    commands.executeCommand(command).then(() => {
      if (getConfig(notificationKey)) {
        window.showInformationMessage(`${label} Server Restarted`);
      }
    });
  };

const isVersionAtLeast = (version: string, minVersion: string): boolean => {
  const parts = version
    .split(".")
    .map((part) => Number.parseInt(part, 10) || 0);
  const minParts = minVersion
    .split(".")
    .map((part) => Number.parseInt(part, 10));
  for (const [index, minPart] of minParts.entries()) {
    const part = parts[index] ?? 0;
    if (part !== minPart) return part > minPart;
  }
  return true;
};

// ===== Server self-watching =====

interface PackageJson {
  name?: string;
  version?: string;
}

const readPackageJson = async (
  dir: string,
): Promise<PackageJson | undefined> => {
  try {
    return JSON.parse(
      await readFile(join(dir, "package.json"), "utf8"),
    ) as PackageJson;
  } catch {
    return undefined;
  }
};

const findNamedPackageJson = async (
  fromDir: string,
): Promise<PackageJson | undefined> => {
  for (let dir = fromDir; ; dir = dirname(dir)) {
    const packageJson = await readPackageJson(dir);
    if (packageJson?.name) return packageJson;
    if (dirname(dir) === dir) return undefined;
  }
};

const findPackageVersion = async (
  packageName: string,
  fromDir: string,
): Promise<string | undefined> => {
  for (let dir = fromDir; ; dir = dirname(dir)) {
    const packageJson = await readPackageJson(
      join(dir, "node_modules", packageName),
    );
    if (packageJson) return packageJson.version;
    if (dirname(dir) === dir) return undefined;
  }
};

const unlessServerWatches =
  (isSelfWatched: (uri: Uri) => Promise<boolean>, restart: () => void) =>
  async (uri: Uri): Promise<void> => {
    if (!(await isSelfWatched(uri))) {
      restart();
    }
  };

type OxcTool = "oxlint" | "oxfmt";

const getOxlintSelfWatchMinVersion = (uri: Uri): string | undefined => {
  if (basename(uri.fsPath).startsWith("tsconfig")) {
    // The server watches tsconfig only for type-aware linting. Otherwise it
    // reads tsconfig only through `oxc.tsConfigPath`, without watching it.
    if (workspace.getConfiguration("oxc", uri).get<string>("tsConfigPath")) {
      return undefined;
    }
    return OXLINT_TSCONFIG_WATCH_MIN_VERSION;
  }
  return OXLINT_LSP_MIN_VERSION;
};

const getOxfmtSelfWatchMinVersion = (uri: Uri): string => {
  switch (basename(uri.fsPath)) {
    case ".prettierignore":
      return OXFMT_PRETTIERIGNORE_WATCH_MIN_VERSION;
    case ".editorconfig":
      return OXFMT_EDITORCONFIG_WATCH_MIN_VERSION;
    default:
      return OXFMT_LSP_MIN_VERSION;
  }
};

const getOxcToolVersion = async (
  tool: OxcTool,
  uri: Uri,
): Promise<string | undefined> => {
  // A custom binary path hides the version.
  if (workspace.getConfiguration("oxc", uri).get<string>(`path.${tool}`)) {
    return undefined;
  }
  const folder = workspace.getWorkspaceFolder(uri);
  if (!folder) return undefined;
  return findPackageVersion(tool, folder.uri.fsPath);
};

const isOxcToolSelfWatched = async (
  tool: OxcTool,
  uri: Uri,
): Promise<boolean> => {
  const minVersion =
    tool === "oxlint"
      ? getOxlintSelfWatchMinVersion(uri)
      : getOxfmtSelfWatchMinVersion(uri);
  if (!minVersion) return false;
  const version = await getOxcToolVersion(tool, uri);
  return version !== undefined && isVersionAtLeast(version, minVersion);
};

// Same lookup order as the TypeScript Native Preview extension. A tsdk can
// point to tsgo, to tsrs (oxc's Rust port of TypeScript 7), or, for the
// native-only sources, to a JS TypeScript the extension then ignores.
const TSDK_SOURCES = [
  { section: "js/ts", key: "tsdk.path" },
  { section: "typescript", key: "tsdk" },
  { section: "typescript.native-preview", key: "tsdk" },
];

// Returns `undefined` for a package that is not a native TypeScript.
const isTsdkPackageSelfWatched = ({
  name = "",
  version = "",
}: PackageJson): boolean | undefined => {
  if (name === "tsrs" || name.startsWith("@tsrs/")) return true;
  const isNative =
    name.startsWith("@typescript/native-preview") ||
    (name === "typescript" && isVersionAtLeast(version, "7.0.0"));
  if (!isNative) {
    return name === "typescript" ? undefined : false;
  }
  const devDate = /-dev\.(\d{8})/.exec(version)?.[1];
  return devDate === undefined || devDate >= TSGO_SNAPSHOT_LSP_DATE;
};

const isTSGoSelfWatched = async (uri: Uri): Promise<boolean> => {
  const folder = workspace.getWorkspaceFolder(uri);
  for (const { section, key } of TSDK_SOURCES) {
    const tsdkPath = workspace.getConfiguration(section, uri).get<string>(key);
    if (!tsdkPath) continue;
    const tsdkDir =
      isAbsolute(tsdkPath) || !folder
        ? tsdkPath
        : join(folder.uri.fsPath, tsdkPath);
    const packageJson = await findNamedPackageJson(tsdkDir);
    if (!packageJson) return false;
    const selfWatched = isTsdkPackageSelfWatched(packageJson);
    if (selfWatched !== undefined) return selfWatched;
  }
  const bundledVersion = (
    extensions.getExtension(TSGO_EXT_ID)?.packageJSON as PackageJson | undefined
  )?.version;
  return (
    bundledVersion !== undefined &&
    isVersionAtLeast(bundledVersion, `0.${TSGO_SNAPSHOT_LSP_DATE}.0`)
  );
};

const initWatcher = (
  watcherName: WatcherKey,
  cb: (uri: Uri) => unknown,
): Disposable => {
  const globs = getConfig(`fileGlobFor${watcherName}`);

  const createEventHandler =
    (type: string) =>
    async (uri: Uri): Promise<void> => {
      const filePath = uri.path || uri.fsPath;
      try {
        await cb(uri);
      } catch (error) {
        throw new Error(
          `Failed to restart server when the file "${filePath}" was ${type}`,
          { cause: error },
        );
      }
    };

  const watchers = globs.map((glob) => {
    const watcher = workspace.createFileSystemWatcher(
      glob,
      false,
      false,
      false,
    );
    watcher.onDidCreate(createEventHandler("created"));
    watcher.onDidChange(createEventHandler("changed"));
    watcher.onDidDelete(createEventHandler("deleted"));
    return watcher;
  });

  return Disposable.from(...watchers);
};

const disposeWatchers = (): void => {
  sharedWatcher?.dispose();
  tsWatcher?.dispose();
  eslintWatcher?.dispose();
  oxlintWatcher?.dispose();
  oxfmtWatcher?.dispose();
  tsgoWatcher?.dispose();
};

export const activate = (_context: ExtensionContext): void => {
  const debouncedRestart = (options: RestartOptions): (() => void) =>
    debounceWithDoubleTimeIfLastCallNear(makeRestartFn(options), 2000);

  const restartTs = debouncedRestart({
    extId: TS_EXT_ID,
    monitorKey: "monitorFilesForTypescript",
    command: "typescript.restartTsServer",
    notificationKey: "showRestartNotificationForTypescript",
    label: "TypeScript",
  });
  const restartEslint = debouncedRestart({
    extId: ESLINT_EXT_ID,
    monitorKey: "monitorFilesForESLint",
    command: "eslint.restart",
    notificationKey: "showRestartNotificationForESLint",
    label: "ESLint",
  });
  const restartOxlint = debouncedRestart({
    extId: OXC_EXT_ID,
    monitorKey: "monitorFilesForOxlint",
    command: "oxc.restartServer",
    notificationKey: "showRestartNotificationForOxlint",
    label: "Oxlint",
  });
  const restartOxfmt = debouncedRestart({
    extId: OXC_EXT_ID,
    monitorKey: "monitorFilesForOxfmt",
    command: "oxc.restartServerFormatter",
    notificationKey: "showRestartNotificationForOxfmt",
    label: "Oxfmt",
  });
  const restartTSGo = debouncedRestart({
    extId: TSGO_EXT_ID,
    monitorKey: "monitorFilesForTSGo",
    command: "typescript.native-preview.restart",
    notificationKey: "showRestartNotificationForTSGo",
    label: "tsgo",
  });

  // These servers watch their own config files through
  // `workspace/didChangeWatchedFiles` from a given version: restarting them on
  // those files is redundant. The shared watcher still restarts them, to pick
  // up a new binary or a config preset updated in node_modules.
  const restartOxlintUnlessSelfWatched = unlessServerWatches(
    (uri) => isOxcToolSelfWatched("oxlint", uri),
    restartOxlint,
  );
  const restartOxfmtUnlessSelfWatched = unlessServerWatches(
    (uri) => isOxcToolSelfWatched("oxfmt", uri),
    restartOxfmt,
  );
  const restartTSGoUnlessSelfWatched = unlessServerWatches(
    isTSGoSelfWatched,
    restartTSGo,
  );

  const setupWatchers = (): void => {
    disposeWatchers();

    sharedWatcher = initWatcher("Shared", () => {
      restartTs();
      restartEslint();
      restartOxlint();
      restartOxfmt();
      restartTSGo();
    });

    if (getConfig("monitorFilesForTypescript")) {
      tsWatcher = initWatcher("Typescript", restartTs);
    }
    if (getConfig("monitorFilesForESLint")) {
      eslintWatcher = initWatcher("ESLint", restartEslint);
    }
    if (getConfig("monitorFilesForOxlint")) {
      oxlintWatcher = initWatcher("Oxlint", restartOxlintUnlessSelfWatched);
    }
    if (getConfig("monitorFilesForOxfmt")) {
      oxfmtWatcher = initWatcher("Oxfmt", restartOxfmtUnlessSelfWatched);
    }
    if (getConfig("monitorFilesForTSGo")) {
      tsgoWatcher = initWatcher("TSGo", restartTSGoUnlessSelfWatched);
    }
  };

  workspace.onDidChangeConfiguration((event) => {
    // Re-initiate the watchers might be overkill when any configuration
    // changed, but it's the easiest way to make sure the watchers are
    // up-to-date with the latest configuration.
    if (event.affectsConfiguration(THIS_EXT_CONFIG_PREFIX)) {
      setupWatchers();
    }
  });

  setupWatchers();
};

export const deactivate = (): void => {
  disposeWatchers();
  console.log(`Extension ${THIS_EXT_ID} is now deactivated!`);
};

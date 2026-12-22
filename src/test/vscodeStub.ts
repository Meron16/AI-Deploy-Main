/** Minimal `vscode` stand-in so modules that import it can be loaded under plain Node for tests. */
import Module from "node:module";

const stub = {
  workspace: { getConfiguration: () => ({ get: (_k: string, d: unknown) => d }) },
  window: { createTerminal: () => ({ show: () => undefined, sendText: () => undefined, exitStatus: undefined }), createStatusBarItem: () => ({ show: () => undefined, hide: () => undefined }), onDidChangeTerminalShellIntegration: () => ({ dispose: () => undefined }), onDidEndTerminalShellExecution: () => ({ dispose: () => undefined }) },
  StatusBarAlignment: { Left: 1 }
};

const original = (Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown })._load;
(Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown })._load = function (request: string, ...rest: unknown[]) {
  return request === "vscode" ? stub : original.call(this, request, ...rest);
};

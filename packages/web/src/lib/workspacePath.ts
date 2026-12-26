// Interpret the Host's path, independent of the client's OS.
function windowsPath(value: string): boolean {
  return /^(?:[a-z]:[\\/]|\\\\)/i.test(value);
}

export function workspacePathKey(value: string): string {
  const path = windowsPath(value) ? value.replace(/\\/g, '/').toLowerCase() : value;
  return path.replace(/\/+$/, '') || '/';
}

export function workspaceName(value: string): string {
  const path = windowsPath(value) ? value.replace(/\\/g, '/') : value;
  return path.split('/').filter(Boolean).pop() || value;
}

import { bytesToBase64Url, generateIdentityKeyPair, isIdentityKeyPair, randomBytes, type IdentityKeyPair } from '@pi-go/protocol';

const IDENTITY_KEY = 'pigo_device_identity_v1';

function readIdentity(): IdentityKeyPair | undefined {
  let raw: string | null;
  try {
    raw = localStorage.getItem(IDENTITY_KEY);
  } catch {
    throw new Error('无法读取设备身份，请允许使用本地存储后重试');
  }
  if (raw === null) return;
  try {
    const stored: unknown = JSON.parse(raw);
    if (isIdentityKeyPair(stored)) return stored;
  } catch {
    // Never include the record or a JSON parser's input snippet in the UI.
  }
  throw new Error('本地设备身份数据异常，已保留原记录。请恢复站点数据后重试');
}

async function initializeIdentity(): Promise<IdentityKeyPair> {
  // Another tab may have completed initialization while this one waited.
  const saved = readIdentity();
  if (saved) return saved;
  const created = generateIdentityKeyPair();
  try {
    const value = JSON.stringify(created);
    localStorage.setItem(IDENTITY_KEY, value);
    // Keep the writer lock briefly while renderer processes receive the
    // storage change. Only first-time setup pays this delay. Check the
    // committed value again before using a one-time pairing link.
    await new Promise<void>(resolve => setTimeout(resolve, 64));
    if (localStorage.getItem(IDENTITY_KEY) === value) return created;
  } catch {
    // Never spend a one-time pairing link on a temporary device identity.
  }
  throw new Error('设备身份保存失败，请检查本地存储权限和剩余空间后重试');
}

// The storage event may arrive after another renderer releases its lock.
// A contender must never treat a stale empty read as permission to write.
function waitForIdentity(): Promise<IdentityKeyPair> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(finish, 3000);
    function changed(event: StorageEvent) {
      if (event.key === IDENTITY_KEY && event.newValue !== null) finish();
    }
    function finish() {
      clearTimeout(timer);
      window.removeEventListener('storage', changed);
      try {
        const identity = readIdentity();
        if (identity) resolve(identity);
        else reject(new Error('未读取到其他窗口保存的设备身份，请重试'));
      } catch (error) {
        reject(error);
      }
    }
    window.addEventListener('storage', changed);
  });
}

// Web Locks can be missing on LAN HTTP pages. Elect one writer by exchanging
// random tickets only. Identity material never goes through the channel.
async function electWriter(): Promise<IdentityKeyPair> {
  if (!globalThis.window?.BroadcastChannel) return initializeIdentity();
  const channel = new BroadcastChannel(IDENTITY_KEY);
  try {
    const ticket = bytesToBase64Url(randomBytes(12));
    let first = ticket;
    channel.onmessage = ({ data }) => {
      if (data === null) channel.postMessage(first);
      else if (typeof data === 'string' && /^[\w-]{16}$/.test(data) && data < first) first = data;
    };
    // Ask earlier tabs to announce themselves, then announce this tab.
    channel.postMessage(null);
    channel.postMessage(ticket);
    await new Promise<void>(resolve => setTimeout(resolve, 120));
    if (first !== ticket) return readIdentity() ?? waitForIdentity();
    return await initializeIdentity();
  } finally {
    channel.close();
  }
}

export async function deviceIdentity(existingOnly = false): Promise<IdentityKeyPair> {
  const saved = readIdentity();
  if (saved) return saved;
  if (existingOnly) throw new Error('本机缺少已绑定的设备身份，请恢复站点数据或使用新链接重新配对');
  const locks = globalThis.window?.navigator?.locks;
  if (!locks) return electWriter();
  return locks.request(IDENTITY_KEY, { ifAvailable: true }, lock =>
    lock ? initializeIdentity() : readIdentity() ?? waitForIdentity()
  );
}

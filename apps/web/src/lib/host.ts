export interface HostInfo {
  menuFiscal: boolean;
}

let current: HostInfo = { menuFiscal: false };

export async function loadHostInfo(): Promise<HostInfo> {
  try {
    const response = await fetch('/api/host', { credentials: 'same-origin' });
    if (response.ok) {
      const data = (await response.json()) as Partial<HostInfo>;
      current = { menuFiscal: data.menuFiscal === true };
    }
  } catch {}
  return current;
}

export function hostInfo(): HostInfo {
  return current;
}

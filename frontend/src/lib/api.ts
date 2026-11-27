/**
 * Backend API client (through the dev-server proxy /api). The JWT is kept in sessionStorage: it is cleared
 * when the tab closes and is not shared across tabs (MVP choice; DECISIONS.md §15.11).
 */
import { koreanApiMessage } from "./api-errors.ts";

const TOKEN_KEY = "slotin.token";

export interface PublicUser {
  id: number;
  email: string;
  role: "WORKER" | "EMPLOYER" | "ADMIN";
  walletAddress: string | null;
}

/** `message` is shown to users (Korean when the code is known); `detail` keeps the backend's message. */
export class ApiError extends Error {
  readonly detail: string;
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(koreanApiMessage(code, message));
    this.detail = message;
    this.name = "ApiError";
  }
}

export const getToken = () => sessionStorage.getItem(TOKEN_KEY);
export const setToken = (token: string | null) => (token === null ? sessionStorage.removeItem(TOKEN_KEY) : sessionStorage.setItem(TOKEN_KEY, token));

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  const token = getToken();
  if (token !== null) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = (await res.json().catch(() => ({}))) as { error?: { code: string; message: string } } & T;
  if (!res.ok) throw new ApiError(res.status, data.error?.code ?? "HTTP_ERROR", data.error?.message ?? res.statusText);
  return data;
}

/** Multipart upload (one file) with the JWT. */
export async function upload<T>(path: string, field: string, file: File): Promise<T> {
  const form = new FormData();
  form.append(field, file);
  const token = getToken();
  const res = await fetch(`/api${path}`, { method: "POST", headers: token === null ? {} : { authorization: `Bearer ${token}` }, body: form });
  const data = (await res.json().catch(() => ({}))) as { error?: { code: string; message: string } } & T;
  if (!res.ok) throw new ApiError(res.status, data.error?.code ?? "HTTP_ERROR", data.error?.message ?? res.statusText);
  return data;
}

/** Authenticated binary download (e.g. evidence files) as a blob URL. */
export async function downloadBlobUrl(path: string): Promise<string> {
  const token = getToken();
  const res = await fetch(`/api${path}`, { headers: token === null ? {} : { authorization: `Bearer ${token}` } });
  if (!res.ok) throw new ApiError(res.status, "HTTP_ERROR", `HTTP ${res.status}`);
  return URL.createObjectURL(await res.blob());
}

/** Public configuration of the backend (GET /config), cached per page load. */
export interface AppConfig {
  chainId: number;
  contracts: Record<string, { address: string; abi: unknown[] }>;
  /** EIP-712 domain of the trusted forwarder (gas sponsoring) and the signature validity in seconds */
  forwarderDomain: { name: string; version: string; chainId: number; verifyingContract: string };
  signatureTtlSeconds: number;
  careerSBT: { address: string; abi: unknown[]; consentPolicyHash: string; eip712Domain: { name: string; version: string; chainId: number; verifyingContract: string }; ipfs: { store: string; gateway: string; gateways: string[] } } | null;
}
let configPromise: Promise<AppConfig> | null = null;
export const appConfig = () => (configPromise ??= api<AppConfig>("GET", "/config"));
/** Gateway prefixes usable from the browser (the backend's development gateway goes through /api). */
export const appGateways = (c: AppConfig) => (c.careerSBT?.ipfs.gateways ?? []).map((g) => (g.startsWith("/") ? `/api${g}` : g));

/** Multipart upload with text fields and one file. */
export async function uploadForm<T>(path: string, fields: Record<string, string>, field: string, file: File): Promise<T> {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  form.append(field, file);
  const token = getToken();
  const res = await fetch(`/api${path}`, { method: "POST", headers: token === null ? {} : { authorization: `Bearer ${token}` }, body: form });
  const data = (await res.json().catch(() => ({}))) as { error?: { code: string; message: string } } & T;
  if (!res.ok) throw new ApiError(res.status, data.error?.code ?? "HTTP_ERROR", data.error?.message ?? res.statusText);
  return data;
}

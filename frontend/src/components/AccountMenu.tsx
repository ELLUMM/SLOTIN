/**
 * Header account menu ("worker1 · 근로자 ▾"): a small dropdown with the account tools that used to sit on the
 * pages — the encryption key (workers: generate + backup + register, restore from a backup, register this
 * browser's key) and the sponsored test-token faucet (workers / employers) — plus logout. Each item opens a
 * dialog. Pages can open a dialog with `openAccountDialog`, and listen for `KEY_CHANGED_EVENT` to reload.
 * The key logic is the one of the former "내 경력" key modal, unchanged.
 */
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { createKeyBackup, exportPublicKey, generateWorkerKeyPair, lockKeyPair, restoreKeyBackup, toBase64Url, type KeyPair } from "../../../shared/career/container.ts";
import { encryptionKeyMessage } from "../../../shared/career/typed-data.ts";
import { api, appConfig, type PublicUser } from "../lib/api.ts";
import { loadKeyPair, saveKeyPair, walletKeyId } from "../lib/career-crypto.ts";
import { slotAmount } from "../lib/format.ts";
import { tokenIface } from "../lib/jobs.ts";
import { faucetOffered } from "../lib/relay-state.ts";
import { relayTx } from "../lib/relay.ts";
import { browserProvider, connectLinkedWallet } from "../lib/wallet.ts";
import { faucetBlockedReason, useRelayLimitsLoad } from "./RelayLimits.tsx";
import { Modal, Toast } from "./ui.tsx";

type DialogKind = "key" | "token";
const OPEN_EVENT = "slotin:account-dialog";
export const KEY_CHANGED_EVENT = "slotin:key-changed";

/** Open an account dialog from anywhere (e.g. the "키 관리" hint on 내 경력). */
export function openAccountDialog(kind: DialogKind) {
  window.dispatchEvent(new CustomEvent<DialogKind>(OPEN_EVENT, { detail: kind }));
}

function download(name: string, text: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  a.download = name;
  a.click();
  URL.revokeObjectURL(a.href);
}

const KeyIcon = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <circle cx="8" cy="9" r="4" />
    <path d="m11 12 9 9m-4-4 3-3m-6 0 3-3" />
  </svg>
);
const TokenIcon = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <circle cx="12" cy="12" r="9" />
    <path d="M12 8v8m-4-4h8" />
  </svg>
);
const LogoutIcon = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3M10 17l5-5-5-5M15 12H4" />
  </svg>
);

export function AccountMenu({ user, label, onLogout }: { user: PublicUser; label: string; onLogout: () => void }) {
  const [open, setOpen] = useState(false);
  const [dialog, setDialog] = useState<DialogKind | null>(null);
  const [toast, setToast] = useState("");
  const box = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const isWorker = user.role === "WORKER";
  const offered = faucetOffered(user.role);

  useEffect(() => {
    const onDoc = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    const onOpen = (e: Event) => setDialog((e as CustomEvent<DialogKind>).detail);
    document.addEventListener("click", onDoc);
    document.addEventListener("keydown", onKey);
    window.addEventListener(OPEN_EVENT, onOpen);
    return () => {
      document.removeEventListener("click", onDoc);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener(OPEN_EVENT, onOpen);
    };
  }, []);

  const pick = (k: DialogKind) => {
    setOpen(false);
    setDialog(k);
  };
  const close = (done?: string) => {
    setDialog(null);
    if (done) setToast(done);
    toggle.current?.focus();
  };

  return (
    <div className="profile" ref={box}>
      <button ref={toggle} type="button" className="profile-toggle" aria-haspopup="menu" aria-expanded={open} aria-controls="profile-menu" onClick={() => setOpen(!open)}>
        {label}
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
      {open && (
        <div className="profile-menu" id="profile-menu" role="menu">
          {isWorker && (
            <>
              <button type="button" role="menuitem" onClick={() => pick("key")}>
                <KeyIcon />
                암호화 키 관리
              </button>
              <div className="menu-divider" />
            </>
          )}
          {offered && (
            <>
              <button type="button" role="menuitem" onClick={() => pick("token")}>
                <TokenIcon />
                테스트 토큰 받기
              </button>
              <div className="menu-divider" />
            </>
          )}
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onLogout();
            }}
          >
            <LogoutIcon />
            로그아웃
          </button>
        </div>
      )}
      {isWorker && <KeyDialog open={dialog === "key"} user={user} onClose={close} />}
      {offered && <TokenDialog open={dialog === "token"} user={user} onClose={close} />}
      <Toast msg={toast} onClose={() => setToast("")} />
    </div>
  );
}

function NoWallet() {
  return (
    <div className="notice warn">
      먼저 지갑을 연결하세요. <Link to="/wallet">지갑 연결</Link>
    </div>
  );
}

/** Encryption key: generate + back up + register, restore from a backup, register this browser's key. */
function KeyDialog({ open, user, onClose }: { open: boolean; user: PublicUser; onClose: (done?: string) => void }) {
  const wallet = user.walletAddress;
  const [registered, setRegistered] = useState<string | null>(null);
  const [localKey, setLocalKey] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [status, setStatus] = useState<{ text: string; error: boolean } | null>(null);
  const [busy, setBusy] = useState(false);

  async function load() {
    if (wallet === null) return;
    const k = await api<{ key: { publicKey: string } | null }>("GET", "/encryption-key");
    setRegistered(k.key?.publicKey ?? null);
    const pair = await loadKeyPair(walletKeyId(wallet));
    setLocalKey(pair ? toBase64Url(await exportPublicKey(pair.publicKey)) : null);
  }
  useEffect(() => {
    if (!open) return;
    setStatus(null);
    setPassword("");
    load().catch((e: Error) => setStatus({ text: `실패: ${e.message}`, error: true }));
  }, [open, wallet]); // eslint-disable-line react-hooks/exhaustive-deps

  async function register(pair: KeyPair) {
    const cfg = await appConfig();
    const signer = await connectLinkedWallet(wallet!, cfg.chainId);
    const publicKey = toBase64Url(await exportPublicKey(pair.publicKey));
    const { previous } = await api<{ previous: string }>("GET", "/encryption-key");
    const message = encryptionKeyMessage({ chainId: cfg.chainId, contract: cfg.careerSBT!.address, userId: user.id, wallet: wallet!, publicKey, previous });
    const signature = await signer.signMessage(message);
    await api("PUT", "/encryption-key", { publicKey, signature });
  }

  const run = async (p: () => Promise<void>, done: string) => {
    setBusy(true);
    setStatus(null);
    try {
      await p();
      window.dispatchEvent(new Event(KEY_CHANGED_EVENT));
      onClose(done);
    } catch (e) {
      setStatus({ text: `실패: ${(e as Error).message}`, error: true });
      await load().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  };
  const needPassword = () => {
    if (password.length >= 12) return false;
    setStatus({ text: "백업 비밀번호를 12자 이상 입력하세요.", error: true });
    return true;
  };
  const generate = () =>
    !needPassword() &&
    run(async () => {
      const pair = await generateWorkerKeyPair();
      download("slotin-career-key-backup.json", await createKeyBackup(pair, password)); // backup before anything else
      const locked = await lockKeyPair(pair);
      await saveKeyPair(walletKeyId(wallet!), locked);
      await register(locked);
    }, "키를 생성하고 백업 파일을 내려받았으며 공개키를 등록했습니다. 백업 파일과 비밀번호를 안전하게 보관하세요.");
  const restore = (file: File | undefined) =>
    file &&
    !needPassword() &&
    run(async () => {
      const pair = await restoreKeyBackup(await file.text(), password);
      await saveKeyPair(walletKeyId(wallet!), pair);
    }, "백업에서 키를 복원했습니다.");
  const registerLocal = () => run(async () => register((await loadKeyPair(walletKeyId(wallet!)))!), "이 브라우저의 키를 등록했습니다.");

  return (
    <Modal open={open} title="암호화 키 관리" onClose={() => onClose()}>
      {wallet === null ? (
        <NoWallet />
      ) : (
        <>
          <div className="key-info">
            <div className="key-row">
              <span>등록된 공개키</span>
              <code>{registered ? `${registered.slice(0, 16)}…` : "없음"}</code>
            </div>
            <div className="key-row">
              <span>이 브라우저의 키</span>
              <code>{localKey ? `${localKey.slice(0, 16)}…` : "없음"}</code>
            </div>
          </div>
          {registered && localKey && registered !== localKey && <p className="fail small">등록된 키와 이 브라우저의 키가 다릅니다.</p>}
          <div className="key-section">
            <label htmlFor="backup-password">백업 비밀번호</label>
            <input id="backup-password" type="password" minLength={12} autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
            <div className="key-help">12자 이상. 키 생성 시 백업 파일을 먼저 내려받습니다. 복원할 때도 이 비밀번호를 씁니다.</div>
            <div className="actions">
              <button type="button" className="btn primary" disabled={busy} onClick={generate}>
                새 키 생성·백업·등록
              </button>
              {localKey && registered !== localKey && (
                <button type="button" className="btn" disabled={busy} onClick={registerLocal}>
                  이 브라우저의 키를 등록
                </button>
              )}
            </div>
          </div>
          <div className="key-section">
            <label htmlFor="backup-file">백업 파일로 이 브라우저에 복원</label>
            <input
              id="backup-file"
              type="file"
              accept="application/json,.json"
              disabled={busy}
              onChange={(e) => {
                restore(e.target.files?.[0]);
                e.target.value = "";
              }}
            />
          </div>
          {status && (
            <p className={status.error ? "setting-status" : "muted small"} role="status">
              {status.text}
            </p>
          )}
          <p className="key-warning">키 교체는 진행 중인 발급이 없을 때만 가능하며 기존 경력증명은 바뀌지 않습니다. 이전 키로 암호화된 파일은 새 키로 열 수 없습니다.</p>
        </>
      )}
    </Modal>
  );
}

/** Sponsored test-token faucet (once per rolling 24 h) with the current balance. */
function TokenDialog({ open, user, onClose }: { open: boolean; user: PublicUser; onClose: (done?: string) => void }) {
  const wallet = user.walletAddress;
  const { limits, error: limitsError, retry: retryLimits } = useRelayLimitsLoad();
  const [balance, setBalance] = useState<string | null>(null);
  const [status, setStatus] = useState<{ text: string; error: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const loadBalance = async () => {
    if (!wallet || !window.ethereum) return;
    const cfg = await appConfig();
    const raw = await browserProvider().call({ to: cfg.contracts.MockToken.address, data: tokenIface.encodeFunctionData("balanceOf", [wallet]) });
    setBalance(slotAmount(BigInt(raw)));
  };
  useEffect(() => {
    if (!open) return;
    setStatus(null);
    loadBalance().catch(() => setBalance(null));
  }, [open, wallet]); // eslint-disable-line react-hooks/exhaustive-deps
  const blocked = faucetBlockedReason(limits, limitsError);
  const request = async () => {
    setBusy(true);
    setStatus(null);
    try {
      const cfg = await appConfig();
      await relayTx({ to: cfg.contracts.MockToken.address, data: tokenIface.encodeFunctionData("faucet", []), fn: "MockToken.faucet", label: "테스트 토큰 받기", linked: wallet! }, (m) => setStatus({ text: m, error: false }));
      onClose("테스트 토큰 1000 SLOT을 받았습니다.");
    } catch (e) {
      setStatus({ text: `실패: ${(e as Error).message}`, error: true });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} title="테스트 토큰 받기" onClose={() => onClose()}>
      {wallet === null ? (
        <NoWallet />
      ) : (
        <>
          <div className="setting-info">
            <span className="muted small">받는 지갑</span>
            <p className="strong wrap-any">{wallet}</p>
            <div className="row gap-top">
              <span className="muted small">현재 잔액</span>
              <b>{balance ?? "-"} SLOT</b>
            </div>
          </div>
          <p className="muted small gap-top">
            한 번에 1000 SLOT을 받습니다. 가스비는 SlotIn이 대납하며{" "}
            {limits === null ? (limitsError === null ? "횟수 제한을 불러오는 중입니다." : "횟수 제한을 불러오지 못했습니다.") : limits.usage.faucetLimit === null ? "횟수 제한이 없습니다." : `24시간에 ${limits.usage.faucetLimit}번만 가능합니다.`}
          </p>
          {blocked && (limits || limitsError) && <p className="muted small">{blocked}</p>}
          {limits === null && limitsError !== null && (
            <button type="button" className="link plain small" onClick={retryLimits}>
              한도 다시 불러오기
            </button>
          )}
          {status && (
            <p className={status.error ? "setting-status" : "muted small"} role="status">
              {status.text}
            </p>
          )}
          <div className="setting-actions">
            <button type="button" className="btn" onClick={() => onClose()}>
              닫기
            </button>
            <button type="button" className="btn primary" disabled={busy || blocked !== null} onClick={request}>
              테스트 토큰 요청
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}

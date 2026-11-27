/**
 * Work trade certificate (근무 거래 확인서, DECISIONS.md §9-2; IMPLEMENTATION_PLAN B4). Built from the timeline
 * read at one block, generated on request for the job's parties and never stored (§9-8).
 *
 *   certificateData(timeline, generatedAt) -> sections of label / value rows (all §9-2 items; tested)
 *   renderCertificatePdf(data)            -> PDF bytes (PDFKit + Noto Sans KR, OFL, backend/assets/fonts)
 *
 * The certificate proves the on-chain trade, agreement and settlement records and that the terms text was not
 * changed after posting (hash match). It does not prove attendance or that the work was actually performed.
 */
import path from "node:path";
import PDFDocument from "pdfkit";
import { BACKEND_ROOT } from "../../config/env.js";
import { slot, type Timeline } from "./service.js";

export const FONT_FILE = path.join(BACKEND_ROOT, "assets", "fonts", "NotoSansKR-Regular.otf");

const CATEGORY = ["카페", "음식점", "편의점", "일반 소매", "기타"];
const EVENT_LABEL: Record<string, string> = {
  JobCreated: "거래 생성·급여 예치",
  WorkerOffered: "채용 제안",
  OfferWithdrawn: "채용 제안 철회",
  OfferRejected: "채용 제안 거절",
  WorkerHired: "채용 수락(확정)",
  CancellationRequested: "상호 취소 요청",
  CancellationRejected: "상호 취소 거절",
  DisputeRaised: "이의 제기",
  SettlementProposed: "정산안 제안",
  SettlementRejected: "정산안 거절",
  SettlementWithdrawn: "정산안 철회",
  JobFinalized: "거래 종료(지급·반환)",
};
const STATUS_LABEL: Record<string, string> = { FUNDED: "모집 중", OFFERED: "채용 제안 중", HIRED: "채용 확정", DISPUTED: "분쟁 중", PAID: "지급 완료", CANCELLED: "취소(반환)", REFUNDED: "분쟁 후 반환" };
const COMPLETION_LABEL: Record<string, string> = {
  NONE: "-",
  NORMAL: "완료 승인 후 지급",
  TIMEOUT: "72시간 무응답 후 지급",
  DISPUTE_PAID: "분쟁 정산 후 근로자 지급",
  DISPUTE_REFUNDED: "분쟁 정산 후 사업주 반환",
  CANCELLED_BY_EMPLOYER: "채용 전 사업주 취소",
  EXPIRED: "미채용 만료",
  CANCELLED_MUTUAL: "채용 후 상호 취소",
};
const OUTCOME_LABEL: Record<string, string> = { PAY_WORKER: "근로자에게 전액 지급", REFUND_EMPLOYER: "사업주에게 전액 반환" };
const ROUTE_LABEL: Record<string, string> = { DIRECT: "직접 전송", FORWARDER: "가스비 대납(Forwarder)", OTHER: "기타 경로" };

export const DISCLAIMER = [
  "이 확인서는 블록체인에 기록된 근무 거래(채용 제안·수락, 약정 시간과 급여, 예치, 취소·분쟁·정산, 최종 지급·반환) 기록과, 세부 근무 조건 원문이 공고 생성 이후 변경되지 않았음(해시 일치)을 확인하는 자료입니다.",
  "실제 출퇴근 및 업무 수행 사실, 근무 조건 내용의 사실 여부, 법적 계약으로서의 효력, 분쟁의 귀책 사유를 보장하거나 증명하지 않습니다.",
  "누적·약정 시간은 약정 근무 시작~종료 시각 기준이며 실제 근로시간이 아닙니다.",
  "확인서는 조회 시점(기준 블록)의 기록으로 생성되며 서비스에 저장되지 않습니다. 확인서 자체의 해시는 블록체인에 기록되지 않습니다.",
];

export const VERIFY_STEPS = [
  "1. 아래 '정규화 JSON' 전문을 UTF-8 바이트로 keccak256 해시합니다.",
  "2. 결과가 블록 탐색기에서 조회한 JobEscrow의 JobCreated 이벤트 termsHash 및 getJob(거래 ID).termsHash와 같은지 확인합니다.",
  "3. WorkerHired 이벤트의 termsHash·nonce가 같은 값인지 확인합니다(채용 수락 시 사용한 조건).",
  "4. 각 트랜잭션 해시를 탐색기에서 열어 이벤트와 행위자 필드를 확인합니다. 대납 거래는 input을 Forwarder execute/executeBatch로 디코딩하고, ExecutedForwardRequest의 nonce와 Forwarder EIP-712 도메인으로 서명자를 복구해 요청자(서명자)와 이벤트 행위자가 같은지 확인합니다.",
];

export interface CertificateSection {
  heading: string;
  rows: [string, string][];
  paragraphs?: string[];
  /** monospace-like long text (canonical JSON) */
  code?: string;
}

export interface CertificateData {
  title: string;
  sections: CertificateSection[];
}

const KST = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
/** "2026. 11. 28. 10:00:00 KST (unix 1700000000)" */
export const time = (unix: string | number | bigint | null | undefined) => (unix == null ? "-" : `${KST.format(new Date(Number(unix) * 1000))} KST (unix ${unix})`);
const category = (code: number | string) => `${CATEGORY[Number(code) - 1] ?? "알 수 없음"} (코드 ${code})`;

/** All certificate items (§9-2) as label / value rows. */
export function certificateData(t: Timeline, generatedAtMs: number): CertificateData {
  const tx = (h: string | null | undefined) => (h == null ? "-" : t.explorerTx === null ? h : `${h}\n${t.explorerTx}${h}`);
  const evAt = (r: { blockNumber: number; logIndex: number }) => t.events.find((e) => e.blockNumber === r.blockNumber && e.logIndex === r.logIndex);
  const j = t.job;
  const sections: CertificateSection[] = [];
  sections.push({
    heading: "1. 문서 정보",
    rows: [
      ["생성 시각(서버)", `${KST.format(new Date(generatedAtMs))} KST`],
      ["기준 블록", `#${t.snapshot.blockNumber} · 블록 시각 ${time(t.snapshot.timestamp)}`],
      ["네트워크", `${t.network} (chainId ${t.chainId})`],
      ["JobEscrow", t.contracts.JobEscrow],
      ["MockToken(SLOT)", t.contracts.MockToken],
      ["Forwarder(ERC-2771)", t.contracts.Forwarder],
    ],
  });
  sections.push({
    heading: "2. 거래 정보 (조회 시점 getJob)",
    rows: [
      ["온체인 거래 ID", j.jobId],
      ["공고", `${t.posting.title} · ${t.posting.workplaceName} (SlotIn 공고 #${t.posting.id})`],
      ["사업주 지갑", j.employer],
      ["근로자 지갑(채용 확정)", t.hiredWorker ?? "채용 확정 전"],
      ["근무 분야", category(j.workCategoryCode)],
      ["약정 근무 시작", time(j.workStart)],
      ["약정 근무 종료", time(j.workEnd)],
      ["약정 급여", slot(j.wage)],
      ["조회 시점 상태", `${STATUS_LABEL[j.status] ?? j.status} (${j.status})${j.completionType !== "NONE" ? ` · ${COMPLETION_LABEL[j.completionType] ?? j.completionType}` : ""}`],
      ["예치 기록", t.deposit === null ? "-" : t.deposit.matchesWage ? `${slot(t.deposit.amount)}: ${t.deposit.from} → JobEscrow · ${time(t.deposit.timestamp)}\n${tx(t.deposit.txHash)}` : `예치 이체 기록을 확인하지 못함\n${tx(t.deposit.txHash)}`],
    ],
  });
  sections.push({
    heading: "3. 채용 제안·수락 기록",
    rows: t.offers.length === 0 ? [["기록", "없음"]] : t.offers.map((o) => [
      `제안 ${o.nonce}`,
      `근로자 ${o.worker}\n제안: ${time(evAt(o.offered)?.timestamp)} · ${tx(o.offered.txHash)}\n결과: ${{ PENDING: "응답 대기", WITHDRAWN: "사업주 철회", REJECTED: "근로자 거절", HIRED: "근로자 수락(채용 확정)", CLOSED: "거래 종료로 마감" }[o.outcome]}${o.closedBy ? ` · ${time(evAt(o.closedBy)?.timestamp)} · 행위자 ${o.closedBy.actor} · ${tx(o.closedBy.txHash)}` : ""}${o.termsHash ? `\n수락 시 termsHash ${o.termsHash}` : ""}`,
    ]),
  });
  sections.push({
    heading: "4. 상호 취소 요청·응답 기록",
    rows: t.cancellations.length === 0 ? [["기록", "없음"]] : t.cancellations.map((c) => [
      `요청 ${c.nonce}`,
      `요청자 ${c.requester} · ${time(evAt(c.requested)?.timestamp)} · ${tx(c.requested.txHash)}\n결과: ${{ PENDING: "응답 대기", REJECTED: "거절", AGREED: "동의(상호 취소)", UNANSWERED: "응답 없이 무효·종료" }[c.outcome]}${c.closedBy ? ` · 행위자 ${c.closedBy.actor} · ${tx(c.closedBy.txHash)}` : ""}`,
    ]),
  });
  sections.push({
    heading: "5. 이의 제기 기록",
    rows: t.dispute === null ? [["기록", "없음"]] : [["이의 제기", `행위자 ${t.dispute.actor} · ${time(t.dispute.timestamp)}\n${tx(t.dispute.txHash)}`]],
  });
  sections.push({
    heading: "6. 정산안 제안·동의·거절·철회 기록",
    rows: t.settlements.length === 0 ? [["기록", "없음"]] : t.settlements.map((s) => [
      `정산안 ${s.nonce}`,
      `제안자 ${s.proposer} · ${OUTCOME_LABEL[s.outcome] ?? s.outcome} · ${time(evAt(s.proposed)?.timestamp)} · ${tx(s.proposed.txHash)}\n결과: ${{ PENDING: "응답 대기", REJECTED: "거절", WITHDRAWN: "제안자 철회", AGREED: "동의(정산 확정)" }[s.result]}${s.closedBy ? ` · ${s.result === "AGREED" ? "동의자" : "행위자"} ${s.closedBy.actor} · ${tx(s.closedBy.txHash)}` : ""}`,
    ]),
  });
  sections.push({
    heading: "7. 최종 지급·반환 기록",
    rows:
      t.final === null
        ? [["기록", "아직 종료되지 않음"]]
        : [
            ["결과", `${STATUS_LABEL[t.final.status] ?? t.final.status} · ${COMPLETION_LABEL[t.final.completionType] ?? t.final.completionType}`],
            ["받은 주소·금액", `${t.final.recipient} · ${slot(t.final.amount)}`],
            ["행위자(actor)", t.final.actor],
            ["시각·트랜잭션", `${time(t.final.timestamp)}\n${tx(t.final.txHash)}`],
            ["이체 기록", t.payout?.matchesAmount ? `JobEscrow → ${t.payout.to} ${slot(t.payout.amount)}` : "이체 기록을 확인하지 못함"],
          ],
  });
  sections.push({
    heading: "8. 전체 이벤트 (요청자와 제출자 구분)",
    paragraphs: ["행위자 = 컨트랙트가 이벤트에 기록한 계정(_msgSender). 요청자 = 직접 호출자 또는 대납 요청의 EIP-712 서명자. 제출자 = 트랜잭션을 보낸 계정(대납 시 SlotIn relayer). 대응 관계를 공개 데이터로 확인하지 못한 경우 요청자를 표시하지 않습니다."],
    rows: t.events.map((e) => [
      `${EVENT_LABEL[e.name] ?? e.name}`,
      [
        `${time(e.timestamp)} · 블록 #${e.blockNumber} · 로그 ${e.logIndex}`,
        `행위자 ${e.actor}`,
        `요청자 ${e.evidence.requester ?? `확인 불가 (${e.evidence.reason})`}`,
        `제출자 ${e.evidence.submitter} · ${ROUTE_LABEL[e.evidence.route]}${e.evidence.forwarderCall ? ` ${e.evidence.forwarderCall}` : ""}${e.evidence.forwarderNonce !== null ? ` · Forwarder nonce ${e.evidence.forwarderNonce}` : ""}`,
        ...(e.evidence.signedCall ? [`서명한 호출 ${e.evidence.signedCall}`] : []),
        tx(e.txHash),
      ].join("\n"),
    ]),
  });
  const d = t.terms.document;
  sections.push({
    heading: "9. 세부 근무 조건과 무결성",
    rows: [
      ["공고 제목", d?.title ?? t.posting.title],
      ["사업장·근무지", `${d?.workplaceName ?? t.posting.workplaceName} · ${d?.workLocation ?? t.posting.workLocation}`],
      ["휴게 시간", d?.breakMinutes === undefined ? "미입력" : `${d.breakMinutes}분`],
      ["업무 내용", d?.duties ?? "미입력"],
      ["salt", t.terms.salt],
      ["DB 원문 재계산 해시", t.terms.recomputedHash],
      ["온체인 termsHash", t.terms.onchainHash],
      ["무결성 검증 결과", t.terms.integrity.ok ? "일치 (해시와 온체인 값 모두 일치)" : `불일치: ${t.terms.integrity.problems.join(", ")}`],
      ["채용 수락 시 termsHash·offerNonce", t.terms.accepted === null ? "채용 수락 기록 없음" : `${t.terms.accepted.termsHash} · 제안 ${t.terms.accepted.offerNonce} · ${t.terms.accepted.matchesOnchain ? "온체인 값과 일치" : "온체인 값과 다름"}`],
    ],
    code: t.terms.json,
  });
  sections.push({ heading: "10. 독립 검증 방법", rows: [], paragraphs: VERIFY_STEPS });
  sections.push({ heading: "11. 유의 사항", rows: [], paragraphs: DISCLAIMER });
  return { title: "근무 거래 확인서", sections };
}

/** PDF bytes of the certificate (A4, Noto Sans KR embedded as a subset). */
/** No OpenType ligatures: text copied from the PDF (canonical JSON, hashes, addresses) must stay byte-exact. */
const PLAIN = { features: { liga: false, clig: false, dlig: false, rlig: false } as never };

export function renderCertificatePdf(data: CertificateData): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 48, info: { Title: data.title, Producer: "SlotIn", Creator: "SlotIn" } });
    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    doc.font(FONT_FILE);
    const width = doc.page.width - 96;
    doc.fontSize(18).text(data.title, { align: "center", ...PLAIN });
    doc.moveDown(0.3).fontSize(8.5).fillColor("#555").text("블록체인 기록 기준 · 실제 근무 수행을 증명하지 않음", { align: "center", ...PLAIN }).fillColor("#000");
    doc.moveDown(0.8);
    for (const s of data.sections) {
      if (doc.y > doc.page.height - 120) doc.addPage();
      doc.fontSize(11.5).text(s.heading, PLAIN);
      doc.moveTo(48, doc.y + 1).lineTo(48 + width, doc.y + 1).strokeColor("#999").stroke();
      doc.moveDown(0.35);
      for (const p of s.paragraphs ?? []) doc.fontSize(8.5).text(p, { width, ...PLAIN }).moveDown(0.2);
      for (const [label, value] of s.rows) {
        if (doc.y > doc.page.height - 80) doc.addPage();
        const y = doc.y;
        doc.fontSize(8.5).fillColor("#444").text(label, 48, y, { width: 120, ...PLAIN });
        const afterLabel = doc.y;
        doc.fillColor("#000").text(value, 176, y, { width: width - 128, ...PLAIN });
        doc.y = Math.max(doc.y, afterLabel) + 3;
        doc.x = 48;
      }
      if (s.code !== undefined) {
        doc.moveDown(0.2).fontSize(8.5).text("정규화 JSON (keccak256 대상, UTF-8):", 48, doc.y, PLAIN);
        doc.fontSize(7.5).fillColor("#222").text(s.code, 48, doc.y, { width, ...PLAIN }).fillColor("#000");
      }
      doc.moveDown(0.8);
    }
    doc.end();
  });
}

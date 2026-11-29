/**
 * Korean messages for backend error codes. The backend keeps English messages (logs, API clients); the
 * screens show these. Unknown codes fall back to the backend message.
 */
const QUAL: Record<string, string> = {
  NO_CREDENTIAL: "경력증명(SBT)이 없어 지원할 수 없습니다. 경력 신청과 발급을 먼저 진행하세요.",
  CREDENTIAL_REVOKED: "경력증명이 철회된 상태라 지원할 수 없습니다. 재심사로 경력증명을 다시 활성화해야 합니다.",
  NOT_ENOUGH_MONTHS: "이 공고 업종의 경력증명 인정 개월 수가 지원 조건보다 적습니다.",
  NOT_ENOUGH_SLOTIN: "이 공고 업종의 SlotIn 정산 완료 거래 횟수가 지원 조건보다 적습니다.",
  CONDITIONS_NOT_MET: "외부 인증 경력과 SlotIn 거래 경력 조건 중 어느 것도 충족하지 않습니다.",
  CHAIN_UNAVAILABLE: "블록체인 조회 실패로 자격을 확인하지 못했습니다. 잠시 후 다시 시도하세요.",
  NO_WALLET: "지갑을 연결해야 지원할 수 있습니다.",
};

const CODES: Record<string, string> = {
  ALREADY_APPLIED: "이미 지원한 공고입니다.",
  TERMS_INTEGRITY_FAILED: "공고의 근무 조건이 블록체인에 등록된 내용과 일치하지 않아 진행할 수 없습니다.",
  NOT_AN_APPLICANT: "이 근로자는 해당 공고의 지원자가 아닙니다.",
  JOB_NOT_FOUND: "트랜잭션에서 이 공고의 일자리 등록(JobCreated)을 찾지 못했습니다.",
  JOB_ALREADY_LINKED: "이 일자리는 이미 다른 공고에 연결되어 있습니다.",
  TX_PENDING: "트랜잭션이 아직 확정되지 않았습니다(확정 대기). 실패가 아니며 다시 보내지 마세요. 잠시 후 자동으로 다시 확인합니다.",
  DRAFT_ALREADY_DEPOSITED: "이 초안은 이미 블록체인에 예치되어 있어 다시 예치하지 않습니다. '예치 미완료'에서 기존 예치를 확인·활성화하세요.",
  DEPOSIT_PENDING: "이 초안의 예치 요청이 아직 처리·확정되는 중이라 다시 예치하지 않습니다. 잠시 후 다시 확인하세요.",
  DEPOSIT_UNRESOLVED: "이 초안의 이전 예치 요청 결과를 확인할 수 없습니다. 이미 실행돼 예치됐을 수 있어 다시 예치하지 않습니다. 새 공고를 등록하기 전에 SLOT 잔액과 '연결되지 않은 온체인 공고'를 확인하세요.",
  DRAFT_EXPIRED: "근무 시작 시각(체인 시각 기준)이 지나 이 초안은 예치·활성화할 수 없습니다. 새 공고로 등록하세요.",
  INSUFFICIENT_BALANCE: "SLOT 잔액이 급여보다 적어 진행하지 않았습니다. 상단 계정 메뉴의 '테스트 토큰 받기'로 SLOT을 받은 뒤 다시 시도하세요.",
  TX_FAILED: "트랜잭션이 실패했습니다.",
  WORK_CATEGORY_MISMATCH: "사업장의 승인 업종이 바뀌어 이 공고를 활성화할 수 없습니다.",
  WORKPLACE_NOT_APPROVED: "승인된 사업장이 아닙니다.",
  EMPLOYER_ROLE_MISSING: "지갑에 온체인 사업주 권한이 아직 없습니다.",
  WALLET_REQUIRED: "먼저 지갑을 연결하세요.",
  FORBIDDEN: "이 계정으로는 할 수 없는 작업입니다.",
  UNAUTHENTICATED: "로그인이 필요합니다. 다시 로그인하세요.",
  NOT_FOUND: "대상을 찾을 수 없습니다.",
  RATE_LIMITED: "요청이 너무 많습니다. 잠시 후 다시 시도하세요.",
  CHAIN_UNAVAILABLE: "블록체인 노드에 연결할 수 없습니다.",
  QUALIFICATION_UNVERIFIABLE: "블록체인 조회 실패로 자격을 확인하지 못해 진행하지 않았습니다(경력 0이나 미충족으로 처리하지 않음). 잠시 후 다시 시도하세요.",
  NOT_JOB_PARTY: "이 거래의 당사자(사업주·채용 확정 근로자)만 볼 수 있습니다.",
  VALIDATION_ERROR: "입력값을 확인하세요.",
  // career credential
  APPLICATION_PENDING: "심사 대기 중인 경력 신청이 이미 있습니다.",
  ENCRYPTION_KEY_REQUIRED: "근로자의 암호화 공개키가 등록되어 있지 않습니다.",
  ISSUANCE_IN_PROGRESS: "진행 중인 발급이 있어 처리할 수 없습니다.",
  ISSUANCE_STALE: "경력증명 버전이 바뀌어 이 발급은 더 이상 유효하지 않습니다. 다시 준비하세요.",
  CONSENT_EXPIRED: "동의 기한이 지났습니다. 발급을 다시 준비해야 합니다.",
  INVALID_CONSENT_SIGNATURE: "동의 서명이 연결된 지갑의 서명이 아닙니다.",
  DECRYPTION_CHECK_FAILED: "파일 복호화 확인 값이 맞지 않습니다. 파일을 다시 확인하세요.",
  INVALID_SIGNATURE: "지갑 서명이 올바르지 않습니다. 연결된 지갑으로 다시 서명하세요.",
  INVALID_PUBLIC_KEY: "암호화 공개키 형식이 올바르지 않습니다.",
  KEY_CHANGED: "그 사이 공개키 등록 상태가 바뀌었습니다. 다시 서명하세요.",
  ADMIN_WALLET_MISMATCH: "연결된 지갑이 현재 CareerSBT 관리자 지갑이 아닙니다.",
  REVOCATION_IN_PROGRESS: "이 경력증명에 대해 진행 중인 철회가 이미 있습니다.",
  RELAY_FROM_MISMATCH: "서명한 지갑이 이 계정에 연결된 지갑과 다릅니다.",
  RELAY_NOT_ALLOWED: "가스비 대납 대상이 아닌 요청입니다(허용되지 않은 컨트랙트·함수 또는 계정 역할).",
  RELAY_GAS_CAP: "요청의 가스 한도가 대납 상한을 넘습니다.",
  RELAY_EXPIRED: "서명한 요청의 유효 시간이 지났습니다. 다시 시도하세요.",
  RELAY_DEADLINE: "서명 유효 기한이 허용 범위를 넘습니다.",
  RELAY_CHECK_FAILED: "SlotIn의 사전 검증을 통과하지 못했습니다.",
  RELAY_BUSY: "이전 대납 요청을 처리하는 중입니다. 잠시 후 다시 시도하세요.",
  RELAY_LIMIT: "오늘(최근 24시간) 가스비 대납 횟수를 모두 사용했습니다.",
  RELAY_FAUCET_LIMIT: "테스트 토큰 받기는 24시간에 1번만 대납됩니다.",
  RELAY_ALREADY_USED: "이미 처리된 서명 요청입니다. 다시 서명하세요.",
  RELAY_INVALID_SIGNATURE: "서명이 요청 내용·현재 nonce와 맞지 않습니다.",
  RELAY_INVALID_REQUEST: "Forwarder가 이 요청을 거부했습니다.",
  RELAY_DUPLICATE: "같은 요청이 이미 접수되었습니다.",
  RELAY_SIGNATURE_STALE: "서명한 요청이 더 이상 유효하지 않습니다(사용됨·만료·대체됨). 다시 서명하세요.",
  RELAY_SIMULATION_FAILED: "컨트랙트가 이 요청을 거부합니다(사전 시뮬레이션 실패). 아무것도 전송되지 않았습니다.",
  RELAY_FEE_CAP: "현재 네트워크 수수료가 대납 상한보다 높습니다. 잠시 후 다시 시도하세요.",
  RELAY_BUDGET: "플랫폼의 오늘 가스비 대납 예산을 모두 사용했습니다. 잠시 후 다시 시도하세요.",
  RELAYER_LOW_BALANCE: "대납 계정의 잔액이 부족해 대납이 중단되었습니다. 관리자에게 알려 주세요.",
  // workplaces
  BUSINESS_NUMBER_TAKEN: "같은 사업자등록번호로 이미 승인된 사업장이 있습니다.",
  WORKPLACE_EXISTS: "이 계정에 같은 사업자등록번호의 사업장이 이미 있습니다. 해당 사업장에서 재신청하세요.",
  PENDING_EXISTS: "이 사업장에 심사 대기 중인 신청이 이미 있습니다.",
  // files
  UNSUPPORTED_FILE: "지원하지 않는 파일입니다. PDF 파일만 제출할 수 있습니다.",
  TOO_MANY_FILES: "파일은 1개만 제출할 수 있습니다.",
  FILE_TOO_LARGE: "파일이 너무 큽니다 (최대 10MB).",
  UPLOAD_TOO_LARGE: "업로드 용량이 너무 큽니다.",
  REQUEST_TOO_LARGE: "요청이 너무 큽니다.",
  FILE_DELETED: "삭제된 파일입니다.",
  UNSUPPORTED_FORM: "자동 추출을 지원하지 않는 문서 양식입니다. 경력을 직접 입력하세요.",
  NO_TEXT_LAYER: "글자 정보가 없는 PDF(스캔 이미지)라 자동 추출할 수 없습니다. 경력을 직접 입력하세요.",
  PDF_UNREADABLE: "증빙 PDF를 읽을 수 없습니다. 경력을 직접 입력하세요.",
  PDF_ENCRYPTED: "암호가 걸린 PDF라 자동 추출할 수 없습니다.",
  PDF_TOO_MANY_PAGES: "페이지가 너무 많아 자동 추출할 수 없습니다.",
  PDF_TOO_LARGE: "파일이 너무 커서 자동 추출할 수 없습니다.",
  PDF_TIMEOUT: "PDF 분석 시간이 초과되었습니다. 경력을 직접 입력하세요.",
  EXTRACTION_FAILED: "자동 추출 중 오류가 발생했습니다. 경력을 직접 입력하세요.",
  EXTRACTION_UNAVAILABLE: "자동 경력 추출이 설정되어 있지 않습니다.",
  EVIDENCE_INTEGRITY: "저장된 증빙 파일이 기록된 해시와 다릅니다.",
  FILE_MISSING: "파일을 찾을 수 없습니다.",
  // account
  EMAIL_TAKEN: "이미 가입된 이메일입니다.",
  INVALID_CREDENTIALS: "이메일 또는 비밀번호가 올바르지 않습니다.",
  WALLET_TAKEN: "이미 다른 계정에 연결된 지갑입니다.",
  WALLET_ALREADY_LINKED: "이 계정에는 이미 지갑이 연결되어 있습니다.",
  INVALID_NONCE: "지갑 연결 요청이 만료되었거나 이미 사용되었습니다. 다시 시도하세요.",
};

export function koreanApiMessage(code: string, message: string): string {
  if (code === "NOT_QUALIFIED") {
    const reason = /\((NO_CREDENTIAL|CREDENTIAL_REVOKED|NOT_ENOUGH_MONTHS|NO_WALLET)\)/.exec(message)?.[1];
    return reason ? QUAL[reason] : "지원 조건을 충족하지 않습니다.";
  }
  if (code === "INVALID_STATE") return `현재 상태에서는 할 수 없는 작업입니다. (${message})`;
  return CODES[code] ?? message;
}

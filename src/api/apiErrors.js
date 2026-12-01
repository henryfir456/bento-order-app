class ApiError extends Error {
  constructor({ code, kind, message, operation = null, status = null, requestId = null }) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.kind = kind;
    this.operation = operation;
    this.status = status;
    this.requestId = requestId;
  }
}

export class ApiConfigurationError extends ApiError {
  constructor(code, message) {
    super({ code, kind: 'configuration', message });
    this.name = 'ApiConfigurationError';
  }
}

export class ApiAuthenticationError extends ApiError {
  constructor(code, message, { operation = null, status = null, requestId = null } = {}) {
    super({ code, kind: 'authentication', message, operation, status, requestId });
    this.name = 'ApiAuthenticationError';
  }
}

export class ApiAuthorizationError extends ApiError {
  constructor(code, message, { operation = null, status = null, requestId = null } = {}) {
    super({ code, kind: 'authorization', message, operation, status, requestId });
    this.name = 'ApiAuthorizationError';
  }
}

export class ApiBackendError extends ApiError {
  constructor(code, message, { operation = null, status = null, requestId = null } = {}) {
    super({ code, kind: 'backend', message, operation, status, requestId });
    this.name = 'ApiBackendError';
  }
}

export class ApiNetworkError extends ApiError {
  constructor(code, message, { operation = null } = {}) {
    super({ code, kind: 'network', message, operation });
    this.name = 'ApiNetworkError';
  }
}

export class ApiContractGapError extends ApiError {
  constructor(code, operation, message) {
    super({ code, kind: 'contract-gap', message, operation });
    this.name = 'ApiContractGapError';
  }
}

export const isApiError = (error) => error instanceof ApiError;

const SAFE_API_CODE = /^[A-Z0-9][A-Z0-9_:-]{0,63}$/;
const SAFE_REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export const formatApiErrorDiagnostic = (error) => {
  const rawCode = String(error?.code || '').trim();
  const rawRequestId = String(error?.requestId || '').trim();
  const code = SAFE_API_CODE.test(rawCode) ? rawCode : '';
  const requestId = SAFE_REQUEST_ID.test(rawRequestId) ? rawRequestId : '';
  if (!code && !requestId) return '';
  return `（${code}${code && requestId ? '・' : ''}${requestId ? `追蹤碼 ${requestId}` : ''}）`;
};

const businessMessages = Object.freeze({
  DEADLINE_CLOSED: '已過截止時間，請重新整理訂單狀態後再試。',
  ORDER_VENDOR_NOT_OPEN: '這家今天沒有開團，請重新整理後再選擇店家。',
  CALENDAR_EXTRA_VENDOR_HAS_ORDERS: '這家已經有人訂了，無法移除。',
  CALENDAR_PRIMARY_VENDOR_REQUIRED: '請先設定當天的主要店家，再加開其他店家。',
  CALENDAR_VENDOR_ALREADY_OPEN: '這家已經是當天的店家。',
  DELEGATED_ORDER_DATE_NOT_ELIGIBLE: 'ProxyAdmin 代點餐僅可選擇今天或未來已開團且尚未截止的日期。',
  IDEMPOTENCY_CONFLICT: '請求內容已變更，請重新確認後再試。',
  IDEMPOTENCY_IN_PROGRESS: '請求仍在處理中，請稍候再試。',
  ORDER_ALREADY_CANCELLED: '訂單已取消，請重新整理訂單狀態。',
  ORDER_FORBIDDEN: '無法取消這筆訂單。',
  ORDER_NOT_FOUND: '找不到這筆訂單，請重新整理訂單狀態。',
  EMPLOYEE_NOT_FOUND: '找不到此員工編號，請確認後再試。',
  EMPLOYEE_INACTIVE: '此員工編號目前未啟用，請洽管理員。',
  EMPLOYEE_ALREADY_LINE_BOUND: '此員工編號已有 LINE ownership，已改用既有員工帳號登入；不會覆蓋原綁定。',
  LINE_LOGIN_REQUIRED: '此員工帳號可使用 LINE 或員工編號登入。',
  UNVERIFIED_EMPLOYEE: '基本資料完成後即可使用一般功能；LINE 綁定是選用功能。',
  LINE_ALREADY_BOUND: '此 LINE 帳號已綁定其他員工，請確認後再試。',
  EMPLOYEE_ID_ALREADY_BOUND: '此員編已綁定其他帳號，請確認員編或聯絡管理員。',
  LINE_BIND_CONFLICT: 'LINE 綁定狀態已變更，請重新登入後再試。',
  INVALID_EMPLOYEE_ID: '員工編號格式不正確，請重新輸入。',
  PROFILE_INVALID: '請確認姓名與基本資料格式。',
  GUEST_SESSION_INVALID: '員工登入已失效，請重新輸入員工編號。',
  EMPLOYEE_BIND_REQUIRED: '此 LINE 帳號尚未綁定員工資料，請先以員工編號登入。',
  USER_EMPLOYEE_ALREADY_BOUND: '此帳號已有不同員編，為保護身份資料不會覆蓋。',
  ADMIN_LINE_AUTH_REQUIRED: '員編綁定需要已綁定員編的 LINE Admin 身份。',
  EMPLOYEE_BIND_CONFLICT: '員編綁定狀態已變更，請重新整理後再試。',
  TRUSTED_UNIQUE_ACTIVE: '可信員工資料已唯一匹配。',
  PENDING_TRUST_REVIEW: '此核驗欄位為歷史相容資訊，現行存取依 LINE 綁定與角色判定。'
});

export const getApiErrorPresentation = (error, operationLabel = '操作') => {
  const code = String(error?.code || '').trim();
  const status = Number(error?.status);
  const withDiagnostic = (message) => `${message}${formatApiErrorDiagnostic(error)}`;

  if (error?.kind === 'network' || code === 'API_REQUEST_FAILED') {
    return {
      category: 'network',
      code,
      message: withDiagnostic(`${operationLabel}失敗，請檢查網路連線後再試。`)
    };
  }

  if (error?.kind === 'authentication' || error?.kind === 'authorization') {
    if (businessMessages[code]) {
      return {
        category: error.kind === 'authorization' ? 'authorization' : 'authentication',
        code,
        message: withDiagnostic(businessMessages[code])
      };
    }
    return {
      category: 'auth',
      code,
      message: withDiagnostic(`${operationLabel}需要重新驗證身份，請重新登入後再試。`)
    };
  }

  if (error?.kind === 'business' || (status >= 400 && status < 500)) {
    return {
      category: 'business',
      code,
      message: withDiagnostic(businessMessages[code]
        || `${operationLabel}失敗（${code || `HTTP ${status}`}），請檢查資料後再試。`)
    };
  }

  return {
    category: 'server',
    code,
    message: withDiagnostic(`${operationLabel}遇到伺服器錯誤，請稍後再試。`)
  };
};

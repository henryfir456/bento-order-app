import {
  ApiAuthenticationError,
  ApiAuthorizationError,
  ApiBackendError,
  ApiContractGapError,
  ApiConfigurationError,
  ApiNetworkError
} from './apiErrors.js';
import { API_TRANSPORTS, resolveApiTransportConfig } from './transportConfig.js';
import { createDeadline } from '../auth/asyncDeadline.js';

const readToken = (authClient, operation) => {
  const token = authClient?.getAccessToken?.();
  if (!token) {
    throw new ApiAuthenticationError(
      'API_AUTH_REQUIRED',
      'An authenticated access token is required.',
      { operation }
    );
  }
  return token;
};

const readWorkerCredential = (authClient, sessionStore, operation, mode = 'auto') => {
  if (mode === 'none') return null;
  if (mode === 'guest' || mode === 'auto') {
    const guestSession = sessionStore?.getGuestSession?.();
    if (guestSession?.token) return { token: guestSession.token, authMode: 'employee_guest' };
    if (mode === 'guest') {
      throw new ApiAuthenticationError(
        'GUEST_SESSION_INVALID',
        'An active employee guest session is required.',
        { operation }
      );
    }
  }
  return { token: readToken(authClient, operation), authMode: 'line' };
};

const queryEntries = (query = {}) => Object.entries(query)
  .filter(([, value]) => value !== undefined && value !== null && value !== '')
  .map(([key, value]) => [key, String(value)]);

const buildWorkerUrl = (baseUrl, path, query) => {
  const url = new URL(`${baseUrl}${path}`);
  queryEntries(query).forEach(([key, value]) => url.searchParams.set(key, value));
  return url.toString();
};

const readWorkerErrorDetails = async (response, fallback) => {
  let body = {};
  try {
    body = await response.clone().json();
  } catch {
    // Preserve the typed error category when the error body is not JSON.
  }
  const requestId = String(response.headers.get('X-Request-Id') || body?.requestId || '').trim();
  return {
    code: typeof body?.error === 'string' && body.error.trim() ? body.error.trim() : fallback,
    requestId: /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(requestId) ? requestId : null
  };
};

const calendarMode = (vendor, mode) => {
  const explicitMode = String(mode || '').trim().toUpperCase();
  if (explicitMode) return explicitMode;
  const normalizedVendor = String(vendor || '').trim();
  return normalizedVendor === '禾拾' || normalizedVendor === '合十' ? 'B' : 'A';
};

const balanceHistoryMonth = (year, month) => {
  const yearValue = String(year ?? '').trim();
  const monthValue = String(month ?? '').trim();
  if (!yearValue || !monthValue) return '';
  return `${yearValue}-${monthValue.padStart(2, '0')}`;
};

const createWorkerRequest = ({ baseUrl, authClient, sessionStore, fetchImpl }) => async (
  operation,
  method,
  path,
  { query, body, extraHeaders = {}, credentialMode = 'auto', signal } = {}
) => {
  const credential = readWorkerCredential(authClient, sessionStore, operation, credentialMode);
  const headers = {
    Accept: 'application/json',
    ...extraHeaders
  };
  if (credential?.token) headers.Authorization = `Bearer ${credential.token}`;
  const options = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }

  let response;
  const deadline = createDeadline({
    timeoutMs: 15000,
    signal,
    error: new ApiNetworkError('API_REQUEST_TIMEOUT', '連線逾時，請按重新連線。', { operation })
  });
  options.signal = deadline.signal;
  try {
    const networkResponse = await deadline.wait(() => fetchImpl(buildWorkerUrl(baseUrl, path, query), options));
    // Buffer the complete body within the same request deadline. All callers,
    // including clone().json() in startup, then read a bounded local response.
    const text = await deadline.wait(() => networkResponse.text());
    response = new Response(networkResponse.status === 204 ? null : text, {
      status: networkResponse.status, statusText: networkResponse.statusText, headers: networkResponse.headers
    });
  } catch (error) {
    if (error?.code === 'API_REQUEST_TIMEOUT' || signal?.aborted) throw error;
    throw new ApiNetworkError(
      'API_REQUEST_FAILED',
      'Worker API request failed.',
      { operation }
    );
  } finally {
    deadline.dispose();
  }

  if (response.status === 401) {
    const { code: errorCode, requestId } = await readWorkerErrorDetails(response, 'API_AUTH_REJECTED');
    if (errorCode === 'GUEST_SESSION_INVALID' && credential?.authMode === 'employee_guest'
      && sessionStore?.getGuestSession?.()?.token === credential.token) {
      sessionStore?.clearGuestSession?.({ reason: 'rejected' });
    } else if (credential?.authMode === 'line' && errorCode !== 'GUEST_SESSION_INVALID') {
      sessionStore?.reportLineSessionRejected?.();
    }
    throw new ApiAuthenticationError(
      errorCode === 'GUEST_SESSION_INVALID' ? errorCode : 'API_AUTH_REJECTED',
      'Worker API authentication failed.',
      { operation, status: response.status, requestId }
    );
  }
  if (response.status === 403) {
    const { code: errorCode, requestId } = await readWorkerErrorDetails(response, 'API_AUTHORIZATION_REJECTED');
    throw new ApiAuthorizationError(
      errorCode,
      'Worker API authorization failed.',
      { operation, status: response.status, requestId }
    );
  }
  if (!response.ok) {
    const { code: errorCode, requestId } = await readWorkerErrorDetails(response, 'API_HTTP_ERROR');
    throw new ApiBackendError(
      errorCode,
      'Worker API returned an unsuccessful response.',
      { operation, status: response.status, requestId }
    );
  }
  return response;
};

const createGasOperations = ({ gasApi, authClient }) => ({
  getIdentity: () => gasApi.post({
    action: 'getUserInfo',
    accessToken: readToken(authClient, 'getIdentity')
  }),
  getBootstrap: ({ bootId } = {}) => gasApi.post({
    action: 'getBootstrapData',
    accessToken: readToken(authClient, 'getBootstrap'),
    bootId,
    deferUiData: true
  }),
  getDeferredBootstrap: ({ bootId } = {}) => gasApi.post({
    action: 'getDeferredBootstrapData',
    accessToken: readToken(authClient, 'getDeferredBootstrap'),
    bootId
  }),
  register: ({ pickupFloor } = {}) => gasApi.post({
    action: 'registerUser',
    accessToken: readToken(authClient, 'register'),
    pickupFloor
  }),
  getCalendar: ({ userId } = {}) => gasApi.get(
    `?action=getCalendarEvents&userId=${userId || ''}&t=${Date.now()}`
  ),
  getMyAnnouncements: () => {
    if (authClient?.isMock) return gasApi.post({
      action: 'getMyAnnouncements',
      accessToken: readToken(authClient, 'getMyAnnouncements')
    });
    throw new ApiContractGapError(
      'ANNOUNCEMENT_INBOX_UNSUPPORTED_TRANSPORT',
      'getMyAnnouncements',
      'The announcement inbox is available through the formal Worker API.'
    );
  },
  getVendorContext: () => {
    if (authClient?.isMock) return gasApi.post({
      action: 'getVendorContext',
      accessToken: readToken(authClient, 'getVendorContext')
    });
    throw new ApiContractGapError(
      'VENDOR_CONTEXT_UNSUPPORTED_TRANSPORT',
      'getVendorContext',
      'Vendor context is available through the formal Worker API.'
    );
  },
  getMyNotifications: () => {
    if (authClient?.isMock) return gasApi.post({
      action: 'getMyNotifications',
      accessToken: readToken(authClient, 'getMyNotifications')
    });
    throw new ApiContractGapError(
      'NOTIFICATIONS_UNSUPPORTED_TRANSPORT',
      'getMyNotifications',
      'Bell notifications are available through the formal Worker API.'
    );
  },
  withdrawBalance: () => { throw new ApiContractGapError('WITHDRAW_UNSUPPORTED_TRANSPORT', 'withdrawBalance', 'Withdrawal is available through the formal Worker API.'); },
  previewReimbursement: () => { throw new ApiContractGapError('REIMBURSEMENT_UNSUPPORTED_TRANSPORT', 'previewReimbursement', 'Reimbursement is available through the formal Worker API.'); },
  listMyReimbursements: () => { throw new ApiContractGapError('REIMBURSEMENT_UNSUPPORTED_TRANSPORT', 'listMyReimbursements', 'Reimbursement is available through the formal Worker API.'); },
  createReimbursement: () => { throw new ApiContractGapError('REIMBURSEMENT_UNSUPPORTED_TRANSPORT', 'createReimbursement', 'Reimbursement is available through the formal Worker API.'); },
  listAdminReimbursements: () => { throw new ApiContractGapError('REIMBURSEMENT_UNSUPPORTED_TRANSPORT', 'listAdminReimbursements', 'Reimbursement is available through the formal Worker API.'); },
  getAutoReimbursementSetting: () => { throw new ApiContractGapError('REIMBURSEMENT_UNSUPPORTED_TRANSPORT', 'getAutoReimbursementSetting', 'Reimbursement is available through the formal Worker API.'); },
  updateAutoReimbursementSetting: () => { throw new ApiContractGapError('REIMBURSEMENT_UNSUPPORTED_TRANSPORT', 'updateAutoReimbursementSetting', 'Reimbursement is available through the formal Worker API.'); },
  decideReimbursement: () => { throw new ApiContractGapError('REIMBURSEMENT_UNSUPPORTED_TRANSPORT', 'decideReimbursement', 'Reimbursement is available through the formal Worker API.'); },
  listMyFeedback: () => { throw new ApiContractGapError('FEEDBACK_UNSUPPORTED_TRANSPORT', 'listMyFeedback', 'Feedback is available through the formal Worker API.'); },
  createFeedback: () => { throw new ApiContractGapError('FEEDBACK_UNSUPPORTED_TRANSPORT', 'createFeedback', 'Feedback is available through the formal Worker API.'); },
  listAdminFeedback: () => { throw new ApiContractGapError('FEEDBACK_UNSUPPORTED_TRANSPORT', 'listAdminFeedback', 'Feedback is available through the formal Worker API.'); },
  deleteFeedback: () => { throw new ApiContractGapError('FEEDBACK_UNSUPPORTED_TRANSPORT', 'deleteFeedback', 'Feedback is available through the formal Worker API.'); },
  updateFeedbackStatus: () => { throw new ApiContractGapError('FEEDBACK_UNSUPPORTED_TRANSPORT', 'updateFeedbackStatus', 'Feedback is available through the formal Worker API.'); },
  getLineFriendship: () => Promise.resolve({ success: true, status: 'UNKNOWN' }),
  getReminderSettings: () => {
    if (authClient?.isMock) return gasApi.post({
      action: 'getReminderSettings',
      accessToken: readToken(authClient, 'getReminderSettings')
    });
    throw new ApiContractGapError(
      'REMINDERS_UNSUPPORTED_TRANSPORT',
      'getReminderSettings',
      'LINE reminders are available through the formal Worker API.'
    );
  },
  updateReminderSettings: (settings = {}) => {
    if (authClient?.isMock) return gasApi.post({
      action: 'updateReminderSettings',
      accessToken: readToken(authClient, 'updateReminderSettings'),
      settings
    });
    throw new ApiContractGapError(
      'REMINDERS_UNSUPPORTED_TRANSPORT',
      'updateReminderSettings',
      'LINE reminders are available through the formal Worker API.'
    );
  },
  markNotificationRead: ({ notificationId } = {}) => {
    if (authClient?.isMock) return gasApi.post({
      action: 'markNotificationRead',
      accessToken: readToken(authClient, 'markNotificationRead'),
      notificationId
    });
    throw new ApiContractGapError(
      'NOTIFICATIONS_UNSUPPORTED_TRANSPORT',
      'markNotificationRead',
      'Bell notifications are available through the formal Worker API.'
    );
  },
  markAllNotificationsRead: () => {
    if (authClient?.isMock) return gasApi.post({
      action: 'markAllNotificationsRead',
      accessToken: readToken(authClient, 'markAllNotificationsRead')
    });
    throw new ApiContractGapError(
      'NOTIFICATIONS_UNSUPPORTED_TRANSPORT',
      'markAllNotificationsRead',
      'Bell notifications are available through the formal Worker API.'
    );
  },
  markAnnouncementRead: ({ announcementId } = {}) => {
    if (authClient?.isMock) return gasApi.post({
      action: 'markAnnouncementRead',
      accessToken: readToken(authClient, 'markAnnouncementRead'),
      announcementId
    });
    throw new ApiContractGapError(
      'ANNOUNCEMENT_INBOX_UNSUPPORTED_TRANSPORT',
      'markAnnouncementRead',
      'The announcement inbox is available through the formal Worker API.'
    );
  },
  dismissAnnouncementAutoPopup: ({ announcementId } = {}) => {
    if (authClient?.isMock) return gasApi.post({
      action: 'dismissAnnouncementAutoPopup',
      accessToken: readToken(authClient, 'dismissAnnouncementAutoPopup'),
      announcementId
    });
    throw new ApiContractGapError(
      'ANNOUNCEMENT_INBOX_UNSUPPORTED_TRANSPORT',
      'dismissAnnouncementAutoPopup',
      'The announcement inbox is available through the formal Worker API.'
    );
  },
  getOrdersMap: ({ userId } = {}) => gasApi.get(
    `?action=getUserAllOrdersMap&userId=${encodeURIComponent(userId || '')}&t=${Date.now()}`
  ),
  getOrderPage: ({ userId, targetDate } = {}) => gasApi.get(
    `?action=getOrderPageData&targetDate=${encodeURIComponent(targetDate || '')}&userId=${encodeURIComponent(userId || '')}&t=${Date.now()}`
  ),
  getBalanceHistory: ({ year, month } = {}) => gasApi.post({
    action: 'getBalanceHistoryByMonth',
    accessToken: readToken(authClient, 'getBalanceHistory'),
    year,
    month
  }),
  getAdminSummary: ({ targetDate, includeMemberBalances = false } = {}) => gasApi.post({
    action: 'getAdminSummary',
    accessToken: readToken(authClient, 'getAdminSummary'),
    targetDate,
    includeMemberBalances
  }),
  getAdminUserLedger: ({ userId, month } = {}) => {
    if (authClient?.isMock) return gasApi.post({
      action: 'getAdminUserLedger',
      accessToken: readToken(authClient, 'getAdminUserLedger'),
      userId,
      month
    });
    throw new ApiContractGapError(
      'ADMIN_USER_LEDGER_UNSUPPORTED_TRANSPORT',
      'getAdminUserLedger',
      'Admin user ledger is not implemented for the GAS transport.'
    );
  },
  getOrderStatistics: ({ period = 'all' } = {}) => {
    if (authClient?.isMock) return gasApi.post({
      action: 'getOrderStatistics',
      accessToken: readToken(authClient, 'getOrderStatistics'),
      period
    });
    throw new ApiContractGapError(
      'ORDER_STATISTICS_UNSUPPORTED_TRANSPORT',
      'getOrderStatistics',
      'Order statistics are not implemented for the GAS transport.'
    );
  },
  getMemberBalances: ({ includeInvalid = false } = {}) => gasApi.post({
    action: 'getMemberBalances',
    accessToken: readToken(authClient, 'getMemberBalances'),
    ...(includeInvalid ? { includeInvalid: true } : {})
  }),
  previewInvalidEmployeeRepair: ({ sourceUserId, targetUserId } = {}) => {
    if (authClient?.isMock) return gasApi.post({
      action: 'previewInvalidEmployeeRepair',
      accessToken: readToken(authClient, 'previewInvalidEmployeeRepair'),
      sourceUserId,
      targetUserId
    });
    throw new ApiContractGapError(
      'INVALID_EMPLOYEE_REPAIR_UNSUPPORTED_TRANSPORT',
      'previewInvalidEmployeeRepair',
      'Invalid employee repair is not implemented for the GAS transport.'
    );
  },
  repairInvalidEmployee: (payload = {}) => {
    if (authClient?.isMock) return gasApi.post({
      action: 'repairInvalidEmployee',
      accessToken: readToken(authClient, 'repairInvalidEmployee'),
      ...payload
    });
    throw new ApiContractGapError(
      'INVALID_EMPLOYEE_REPAIR_UNSUPPORTED_TRANSPORT',
      'repairInvalidEmployee',
      'Invalid employee repair is not implemented for the GAS transport.'
    );
  },
  getInvalidEmployeeRepairAudit: () => {
    if (authClient?.isMock) return gasApi.post({
      action: 'getInvalidEmployeeRepairAudit',
      accessToken: readToken(authClient, 'getInvalidEmployeeRepairAudit')
    });
    throw new ApiContractGapError(
      'INVALID_EMPLOYEE_REPAIR_UNSUPPORTED_TRANSPORT',
      'getInvalidEmployeeRepairAudit',
      'Invalid employee repair audit is not implemented for the GAS transport.'
    );
  },
  getVendors: () => {
    if (authClient?.isMock) return gasApi.get(`?action=getVendors&t=${Date.now()}`);
    throw new ApiContractGapError(
      'VENDOR_HUB_UNSUPPORTED_TRANSPORT',
      'getVendors',
      'Vendor Hub is not implemented for the GAS transport.'
    );
  },
  getVendor: ({ vendorId } = {}) => {
    if (authClient?.isMock) return gasApi.get(
      `?action=getVendor&vendorId=${encodeURIComponent(vendorId || '')}&t=${Date.now()}`
    );
    throw new ApiContractGapError(
      'VENDOR_HUB_UNSUPPORTED_TRANSPORT',
      'getVendor',
      'Vendor Hub is not implemented for the GAS transport.'
    );
  },
  updateVendor: ({ vendorId, payload = {} } = {}) => {
    if (authClient?.isMock) return gasApi.post({
      action: 'updateVendor',
      accessToken: readToken(authClient, 'updateVendor'),
      vendorId,
      ...payload
    });
    throw new ApiContractGapError(
      'VENDOR_HUB_UNSUPPORTED_TRANSPORT',
      'updateVendor',
      'Vendor Hub is not implemented for the GAS transport.'
    );
  },
  getVendorOperations: ({ month } = {}) => {
    if (authClient?.isMock) return gasApi.get(
      `?action=getVendorOperations&month=${encodeURIComponent(String(month || ''))}&t=${Date.now()}`
    );
    throw new ApiContractGapError('VENDOR_OPERATIONS_UNSUPPORTED_TRANSPORT', 'getVendorOperations', 'Vendor operations are implemented only by Worker and local Mock transports.');
  },
  getVendorFootprints: ({ period } = {}) => {
    if (authClient?.isMock) return gasApi.get(
      `?action=getVendorFootprints&period=${encodeURIComponent(String(period || 'all'))}&t=${Date.now()}`
    );
    throw new ApiContractGapError('VENDOR_OPERATIONS_UNSUPPORTED_TRANSPORT', 'getVendorFootprints', 'Vendor footprints are implemented only by Worker and local Mock transports.');
  },
  getAdminVendorOperations: ({ month, vendorId } = {}) => {
    if (authClient?.isMock) return gasApi.get(
      `?action=getAdminVendorOperations&month=${encodeURIComponent(String(month || ''))}`
        + `&vendorId=${encodeURIComponent(String(vendorId || ''))}&t=${Date.now()}`
    );
    throw new ApiContractGapError('VENDOR_OPERATIONS_UNSUPPORTED_TRANSPORT', 'getAdminVendorOperations', 'Vendor operations are implemented only by Worker and local Mock transports.');
  },
  getVendorHistoryImport: ({ vendorId } = {}) => {
    if (authClient?.isMock) return gasApi.get(
      `?action=getVendorHistoryImport&vendorId=${encodeURIComponent(String(vendorId || ''))}&t=${Date.now()}`
    );
    throw new ApiContractGapError('VENDOR_OPERATIONS_UNSUPPORTED_TRANSPORT', 'getVendorHistoryImport', 'Vendor history import is implemented only by Worker and local Mock transports.');
  },
  applyVendorHistoryImport: ({ vendorId, expectedVersions, expectedNames } = {}) => {
    if (authClient?.isMock) return gasApi.post({ action: 'applyVendorHistoryImport', vendorId, expectedVersions, expectedNames });
    throw new ApiContractGapError('VENDOR_OPERATIONS_UNSUPPORTED_TRANSPORT', 'applyVendorHistoryImport', 'Vendor history import is implemented only by Worker and local Mock transports.');
  },
  recordVendorPayment: (payload = {}) => {
    if (authClient?.isMock) return gasApi.post({ action: 'recordVendorPayment', ...payload });
    throw new ApiContractGapError('VENDOR_OPERATIONS_UNSUPPORTED_TRANSPORT', 'recordVendorPayment', 'Vendor payments are implemented only by Worker and local Mock transports.');
  },
  reverseVendorPayment: ({ paymentId, reason, confirmed } = {}) => {
    if (authClient?.isMock) return gasApi.post({ action: 'reverseVendorPayment', paymentId, reason, confirmed });
    throw new ApiContractGapError('VENDOR_OPERATIONS_UNSUPPORTED_TRANSPORT', 'reverseVendorPayment', 'Vendor payments are implemented only by Worker and local Mock transports.');
  },
  acknowledgeVendorPayment: ({ paymentId } = {}) => {
    if (authClient?.isMock) return gasApi.post({ action: 'acknowledgeVendorPayment', paymentId });
    throw new ApiContractGapError('VENDOR_OPERATIONS_UNSUPPORTED_TRANSPORT', 'acknowledgeVendorPayment', 'Vendor payments are implemented only by Worker and local Mock transports.');
  },
  disputeVendorPayment: ({ paymentId, reason } = {}) => {
    if (authClient?.isMock) return gasApi.post({ action: 'disputeVendorPayment', paymentId, reason });
    throw new ApiContractGapError('VENDOR_OPERATIONS_UNSUPPORTED_TRANSPORT', 'disputeVendorPayment', 'Vendor payments are implemented only by Worker and local Mock transports.');
  },
  resolveVendorPaymentDispute: ({ paymentId, resolution } = {}) => {
    if (authClient?.isMock) return gasApi.post({ action: 'resolveVendorPaymentDispute', paymentId, resolution });
    throw new ApiContractGapError('VENDOR_OPERATIONS_UNSUPPORTED_TRANSPORT', 'resolveVendorPaymentDispute', 'Vendor payments are implemented only by Worker and local Mock transports.');
  },
  adjustVendorPaymentAllocation: ({ allocationId, deltaTwd, reason } = {}) => {
    if (authClient?.isMock) return gasApi.post({ action: 'adjustVendorPaymentAllocation', allocationId, deltaTwd, reason });
    throw new ApiContractGapError('VENDOR_OPERATIONS_UNSUPPORTED_TRANSPORT', 'adjustVendorPaymentAllocation', 'Vendor payments are implemented only by Worker and local Mock transports.');
  },
  toggleLike: ({ date, userId } = {}) => gasApi.post({
    action: 'toggleLike',
    date,
    accessToken: readToken(authClient, 'toggleLike'),
    userId
  }),
  setCalendarVendor: ({ adminUserId, dateStr, vendor } = {}) => gasApi.post({
    action: 'adminSetVendor',
    accessToken: readToken(authClient, 'setCalendarVendor'),
    adminUserId,
    dateStr,
    vendor
  }),
  submitOrder: ({ userId, pickup_floor, target_date, items, note } = {}) => gasApi.post({
    action: 'submitOrder',
    accessToken: readToken(authClient, 'submitOrder'),
    userId,
    pickup_floor,
    target_date,
    items,
    note
  }),
  cancelOrder: ({ userId, orderId, date } = {}) => gasApi.post({
    action: 'cancelOrder',
    accessToken: readToken(authClient, 'cancelOrder'),
    userId,
    orderId,
    date
  }),
  updatePickupFloor: ({ pickupFloor } = {}) => gasApi.post({
    action: 'updateMyPickupFloor',
    accessToken: readToken(authClient, 'updatePickupFloor'),
    pickupFloor
  }),
  topUpBalance: ({ adminUserId, targetUserId, amount, note } = {}) => gasApi.post({
    action: 'topUpBalance',
    accessToken: readToken(authClient, 'topUpBalance'),
    adminUserId,
    targetUserId,
    amount,
    note
  })
});

const createWorkerOperations = ({ workerRequest }) => ({
  reportClientError: (report) => workerRequest(
    'reportClientError',
    'POST',
    '/api/client-errors',
    { credentialMode: 'none', body: report }
  ),
  employeeGuestLogin: ({ employeeId } = {}) => workerRequest(
    'employeeGuestLogin',
    'POST',
    '/api/auth/employee-guest',
    { credentialMode: 'none', body: { employeeId } }
  ),
  completeEmployeeGuestOnboarding: ({ guestToken, displayName, pickupFloor } = {}) => workerRequest(
    'completeEmployeeGuestOnboarding',
    'POST',
    '/api/auth/employee-guest/onboarding',
    {
      credentialMode: 'none',
      body: { displayName, pickupFloor },
      extraHeaders: { 'X-Employee-Guest-Session': String(guestToken || '').trim() }
    }
  ),
  lineEmployeeLookup: ({ employeeId } = {}) => workerRequest(
    'lineEmployeeLookup',
    'POST',
    '/api/auth/line-employee-lookup',
    { credentialMode: 'line', body: { employeeId } }
  ),
  lineEmployeeBind: ({ employeeId, displayName, pickupFloor } = {}) => workerRequest(
    'lineEmployeeBind',
    'POST',
    '/api/auth/line-employee-bind',
    {
      credentialMode: 'line',
      body: { employeeId, displayName, pickupFloor }
    }
  ),
  bindLine: ({ guestToken, displayName, pickupFloor } = {}) => workerRequest(
    'bindLine',
    'POST',
    '/api/auth/line-bind',
    {
      credentialMode: 'line',
      ...((displayName || pickupFloor) ? {
        body: { displayName, pickupFloor }
      } : {}),
      extraHeaders: { 'X-Employee-Guest-Session': String(guestToken || '').trim() }
    }
  ),
  getIdentity: ({ signal } = {}) => workerRequest('getIdentity', 'GET', '/api/me', { signal }),
  getBootstrap: async ({ bootId, targetDate, signal } = {}) => {
    // The formal bootstrap route is registered-only. Read canonical identity
    // first so an authenticated unregistered user reaches registration.
    const identityResponse = await workerRequest('getIdentity', 'GET', '/api/me', { signal });
    let identity;
    try {
      identity = await identityResponse.clone().json();
    } catch {
      identity = null;
    }
    if (identity?.success && identity.registered === false) return identityResponse;

    return workerRequest(
      'getBootstrap',
      'GET',
      '/api/bootstrap',
      { query: { bootId, targetDate }, signal }
    );
  },
  getDeferredBootstrap: ({ bootId } = {}) => workerRequest(
    'getDeferredBootstrap',
    'GET',
    '/api/bootstrap/deferred',
    { query: { bootId } }
  ),
  register: ({ pickupFloor } = {}) => workerRequest(
    'register',
    'POST',
    '/api/register',
    { body: { pickupFloor } }
  ),
  getMyAnnouncements: () => workerRequest(
    'getMyAnnouncements', 'GET', '/api/me/announcements'
  ),
  getVendorContext: () => workerRequest(
    'getVendorContext', 'GET', '/api/vendor/context'
  ),
  getMyNotifications: () => workerRequest(
    'getMyNotifications', 'GET', '/api/me/notifications'
  ),
  withdrawBalance: ({ targetUserId, amount, note, idempotencyKey } = {}) => workerRequest(
    'withdrawBalance',
    'POST',
    '/api/admin/balances/withdraw',
    {
      extraHeaders: { 'Idempotency-Key': String(idempotencyKey || '').trim() },
      body: { targetUserId, amount, note }
    }
  ),
  previewReimbursement: ({ date } = {}) => workerRequest(
    'previewReimbursement', 'GET', '/api/me/reimbursements/preview', { query: { date } }
  ),
  listMyReimbursements: () => workerRequest(
    'listMyReimbursements', 'GET', '/api/me/reimbursements'
  ),
  createReimbursement: ({ orderDate, note } = {}) => workerRequest(
    'createReimbursement', 'POST', '/api/me/reimbursements', { body: { orderDate, note } }
  ),
  listAdminReimbursements: ({ status } = {}) => workerRequest(
    'listAdminReimbursements', 'GET', '/api/admin/reimbursements', { query: { status } }
  ),
  getAutoReimbursementSetting: () => workerRequest(
    'getAutoReimbursementSetting', 'GET', '/api/admin/reimbursements/auto-setting'
  ),
  updateAutoReimbursementSetting: ({ enabled, requesterUserId } = {}) => workerRequest(
    'updateAutoReimbursementSetting', 'PUT', '/api/admin/reimbursements/auto-setting',
    { body: { enabled: enabled === true, requesterUserId } }
  ),
  decideReimbursement: ({ requestId, decision, note } = {}) => workerRequest(
    'decideReimbursement',
    'POST',
    `/api/admin/reimbursements/${encodeURIComponent(String(requestId || '').trim())}/${decision === 'approve' ? 'approve' : 'reject'}`,
    { body: { note } }
  ),
  listMyFeedback: () => workerRequest('listMyFeedback', 'GET', '/api/me/feedback'),
  createFeedback: ({ category, targetName, rating, message, isAnonymous } = {}) => workerRequest(
    'createFeedback', 'POST', '/api/me/feedback', { body: { category, targetName, rating, message, isAnonymous } }
  ),
  listAdminFeedback: ({ status, category } = {}) => workerRequest(
    'listAdminFeedback', 'GET', '/api/admin/feedback', { query: { status, category } }
  ),
  deleteFeedback: ({ feedbackId } = {}) => workerRequest(
    'deleteFeedback', 'DELETE', `/api/admin/feedback/${encodeURIComponent(String(feedbackId || '').trim())}`
  ),
  updateFeedbackStatus: ({ feedbackId, status, note } = {}) => workerRequest(
    'updateFeedbackStatus',
    'POST',
    `/api/admin/feedback/${encodeURIComponent(String(feedbackId || '').trim())}/status`,
    { body: { status, note } }
  ),
  getLineFriendship: () => workerRequest(
    'getLineFriendship', 'GET', '/api/me/line-friendship'
  ),
  getReminderSettings: () => workerRequest(
    'getReminderSettings', 'GET', '/api/me/reminder-settings'
  ),
  updateReminderSettings: (settings = {}) => workerRequest(
    'updateReminderSettings', 'PUT', '/api/me/reminder-settings', { body: settings }
  ),
  markNotificationRead: ({ notificationId } = {}) => workerRequest(
    'markNotificationRead',
    'POST',
    `/api/me/notifications/${encodeURIComponent(String(notificationId || '').trim())}/read`
  ),
  markAllNotificationsRead: () => workerRequest(
    'markAllNotificationsRead', 'POST', '/api/me/notifications/read-all'
  ),
  markAnnouncementRead: ({ announcementId } = {}) => workerRequest(
    'markAnnouncementRead',
    'POST',
    `/api/me/announcements/${encodeURIComponent(String(announcementId || '').trim())}/read`
  ),
  dismissAnnouncementAutoPopup: ({ announcementId } = {}) => workerRequest(
    'dismissAnnouncementAutoPopup',
    'POST',
    `/api/me/announcements/${encodeURIComponent(String(announcementId || '').trim())}/dismiss`
  ),
  getCalendar: ({ viewAsUserId } = {}) => workerRequest(
    'getCalendar',
    'GET',
    '/api/calendar',
    { query: { viewAs: viewAsUserId } }
  ),
  getOrdersMap: ({ viewAsUserId, targetUserId } = {}) => workerRequest(
    'getOrdersMap',
    'GET',
    '/api/orders/map',
    { query: { viewAs: viewAsUserId, targetUserId } }
  ),
  getOrdersHistory: ({ viewAsUserId, targetUserId } = {}) => workerRequest(
    'getOrdersHistory', 'GET', '/api/orders/history',
    { query: { viewAs: viewAsUserId, targetUserId } }
  ),
  getOrderStatistics: ({ period = 'all', viewAsUserId } = {}) => workerRequest(
    'getOrderStatistics', 'GET', '/api/orders/statistics',
    { query: { period, viewAs: viewAsUserId } }
  ),
  getOrderPage: ({ targetDate, viewAsUserId, targetUserId, vendor } = {}) => workerRequest(
    'getOrderPage',
    'GET',
    '/api/order-page',
    { query: { targetDate, viewAs: viewAsUserId, targetUserId, vendor } }
  ),
  getOrderTargets: () => workerRequest(
    'getOrderTargets',
    'GET',
    '/api/orders/targets'
  ),
  updatePickupFloor: ({ displayName, pickupFloor } = {}) => workerRequest(
    'updatePickupFloor',
    'PATCH',
    '/api/me/pickup-floor',
    { body: { displayName, pickupFloor } }
  ),
  getBalanceHistory: ({ year, month, viewAsUserId } = {}) => workerRequest(
    'getBalanceHistory',
    'GET',
    '/api/me/balance/history',
    { query: { month: balanceHistoryMonth(year, month), viewAs: viewAsUserId } }
  ),
  getAdminSummary: ({ targetDate, includeMemberBalances = false, viewAsUserId } = {}) => workerRequest(
    'getAdminSummary',
    'GET',
    '/api/admin/summary',
    { query: { date: targetDate, includeMemberBalances, viewAs: viewAsUserId } }
  ),
  getAdminAnnouncements: () => workerRequest(
    'getAdminAnnouncements',
    'GET',
    '/api/admin/announcements'
  ),
  createAdminAnnouncement: (payload = {}) => workerRequest(
    'createAdminAnnouncement',
    'POST',
    '/api/admin/announcements',
    { body: payload }
  ),
  updateAdminAnnouncement: (id, payload = {}) => workerRequest(
    'updateAdminAnnouncement',
    'PATCH',
    `/api/admin/announcements/${encodeURIComponent(String(id || '').trim())}`,
    { body: payload }
  ),
  deleteAdminAnnouncement: (id) => workerRequest(
    'deleteAdminAnnouncement',
    'DELETE',
    `/api/admin/announcements/${encodeURIComponent(String(id || '').trim())}`
  ),
  getAdminMenuChanges: ({ vendor, itemCode, variantKey, query, fromDate, toDate, month } = {}) => workerRequest(
    'getAdminMenuChanges',
    'GET',
    '/api/admin/menu/changes',
    { query: { vendor, itemCode, variantKey, q: query, fromDate, toDate, month } }
  ),
  createAdminMenuChange: (payload = {}) => workerRequest(
    'createAdminMenuChange',
    'POST',
    '/api/admin/menu/changes',
    { body: payload }
  ),
  getAdminMenuPreview: ({ vendor, targetDate } = {}) => workerRequest(
    'getAdminMenuPreview',
    'GET',
    '/api/admin/menu/preview',
    { query: { vendor, targetDate } }
  ),
  getAdminMenuVendors: () => workerRequest(
    'getAdminMenuVendors',
    'GET',
    '/api/admin/menu/vendors'
  ),
  getAdminDailyFlavorSyncStatus: () => workerRequest(
    'getAdminDailyFlavorSyncStatus',
    'GET',
    '/api/admin/daily-flavors/sync-status'
  ),
  syncAdminDailyFlavors: () => workerRequest(
    'syncAdminDailyFlavors',
    'POST',
    '/api/admin/daily-flavors/sync'
  ),
  getVendors: ({ viewAsUserId } = {}) => workerRequest(
    'getVendors',
    'GET',
    '/api/vendors',
    { query: { viewAs: viewAsUserId } }
  ),
  getVendor: ({ vendorId, viewAsUserId } = {}) => workerRequest(
    'getVendor',
    'GET',
    `/api/vendors/${encodeURIComponent(String(vendorId || '').trim())}`,
    { query: { viewAs: viewAsUserId } }
  ),
  updateVendor: ({ vendorId, payload = {} } = {}) => workerRequest(
    'updateVendor',
    'PATCH',
    `/api/admin/vendors/${encodeURIComponent(String(vendorId || '').trim())}`,
    { body: payload }
  ),
  getVendorFootprints: ({ period } = {}) => workerRequest(
    'getVendorFootprints', 'GET', '/api/vendor/footprints', { query: { period } }
  ),
  getVendorOperations: ({ month } = {}) => workerRequest(
    'getVendorOperations', 'GET', '/api/vendor/orders', { query: { month } }
  ),
  getAdminVendorOperations: ({ month, vendorId } = {}) => workerRequest(
    'getAdminVendorOperations', 'GET', '/api/admin/vendor-operations', { query: { month, vendorId } }
  ),
  getVendorHistoryImport: ({ vendorId } = {}) => workerRequest(
    'getVendorHistoryImport', 'GET', '/api/admin/vendor-history-import', { query: { vendorId } }
  ),
  applyVendorHistoryImport: ({ vendorId, expectedVersions, expectedNames } = {}) => workerRequest(
    'applyVendorHistoryImport', 'POST', '/api/admin/vendor-history-import', { body: { vendorId, expectedVersions, expectedNames } }
  ),
  recordVendorPayment: (payload = {}) => workerRequest(
    'recordVendorPayment', 'POST', '/api/admin/vendor-payments', { body: payload }
  ),
  reverseVendorPayment: ({ paymentId, reason, confirmed } = {}) => workerRequest(
    'reverseVendorPayment', 'POST',
    `/api/admin/vendor-payments/${encodeURIComponent(String(paymentId || '').trim())}/reversals`,
    { body: { reason, confirmed } }
  ),
  acknowledgeVendorPayment: ({ paymentId } = {}) => workerRequest(
    'acknowledgeVendorPayment', 'POST',
    `/api/vendor/payments/${encodeURIComponent(String(paymentId || '').trim())}/acknowledgement`
  ),
  disputeVendorPayment: ({ paymentId, reason } = {}) => workerRequest(
    'disputeVendorPayment', 'POST',
    `/api/vendor/payments/${encodeURIComponent(String(paymentId || '').trim())}/disputes`,
    { body: { reason } }
  ),
  resolveVendorPaymentDispute: ({ paymentId, resolution } = {}) => workerRequest(
    'resolveVendorPaymentDispute', 'POST',
    `/api/admin/vendor-payments/${encodeURIComponent(String(paymentId || '').trim())}/dispute-resolution`,
    { body: { resolution } }
  ),
  adjustVendorPaymentAllocation: ({ allocationId, deltaTwd, reason } = {}) => workerRequest(
    'adjustVendorPaymentAllocation', 'POST',
    `/api/admin/vendor-payment-allocations/${encodeURIComponent(String(allocationId || '').trim())}/adjustments`,
    { body: { deltaTwd, reason } }
  ),
  getMemberBalances: ({ includeInvalid = false } = {}) => workerRequest(
    'getMemberBalances',
    'GET',
    '/api/admin/members/balances',
    { query: { includeInvalid: includeInvalid ? 'true' : undefined } }
  ),
  updateAdminUserName: ({ userId, displayName } = {}) => workerRequest(
    'updateAdminUserName', 'PATCH',
    `/api/admin/users/${encodeURIComponent(String(userId || '').trim())}/name`,
    { credentialMode: 'line', body: { displayName } }
  ),
  updateAdminUserRole: ({ userId, role } = {}) => workerRequest(
    'updateAdminUserRole', 'PUT',
    `/api/admin/users/${encodeURIComponent(String(userId || '').trim())}/role`,
    { credentialMode: 'line', body: { role } }
  ),
  getAdminUserLedger: ({ userId, month } = {}) => workerRequest(
    'getAdminUserLedger',
    'GET',
    `/api/admin/users/${encodeURIComponent(String(userId || '').trim())}/ledger`,
    { query: { month }, credentialMode: 'line' }
  ),
  adminBindEmployee: ({ userId, employeeId } = {}) => workerRequest(
    'adminBindEmployee',
    'POST',
    `/api/admin/users/${encodeURIComponent(String(userId || '').trim())}/employee-binding`,
    { credentialMode: 'line', body: { employeeId } }
  ),
  previewAdminLineBindingTransfer: ({ sourceUserId, employeeId } = {}) => workerRequest(
    'previewAdminLineBindingTransfer',
    'GET',
    `/api/admin/users/${encodeURIComponent(String(sourceUserId || '').trim())}/line-binding-transfer-preview`,
    { query: { employeeId }, credentialMode: 'line' }
  ),
  transferAdminLineBinding: ({ sourceUserId, employeeId, previewFingerprint } = {}) => workerRequest(
    'transferAdminLineBinding',
    'POST',
    `/api/admin/users/${encodeURIComponent(String(sourceUserId || '').trim())}/line-binding-transfer`,
    {
      credentialMode: 'line',
      body: { employeeId, previewFingerprint }
    }
  ),
  previewInvalidEmployeeRepair: ({ sourceUserId, targetUserId } = {}) => workerRequest(
    'previewInvalidEmployeeRepair',
    'GET',
    `/api/admin/users/${encodeURIComponent(String(sourceUserId || '').trim())}/invalid-employee-repair-preview`,
    { query: { targetUserId }, credentialMode: 'line' }
  ),
  repairInvalidEmployee: ({ sourceUserId, targetUserId, expectedSourceUpdatedAt, expectedTargetUpdatedAt, expectedSourceDisplayName, expectedSourceEmployeeId, expectedTargetEmployeeId, expectedSourceBalance, expectedTargetBalance, confirmTargetDisplayName } = {}) => workerRequest(
    'repairInvalidEmployee',
    'POST',
    `/api/admin/users/${encodeURIComponent(String(sourceUserId || '').trim())}/invalid-employee-repair`,
    {
      credentialMode: 'line',
      body: { targetUserId, expectedSourceUpdatedAt, expectedTargetUpdatedAt, expectedSourceDisplayName, expectedSourceEmployeeId, expectedTargetEmployeeId, expectedSourceBalance, expectedTargetBalance, confirmTargetDisplayName }
    }
  ),
  getInvalidEmployeeRepairAudit: () => workerRequest(
    'getInvalidEmployeeRepairAudit',
    'GET',
    '/api/admin/invalid-employee-repairs',
    { credentialMode: 'line' }
  ),
  toggleLike: ({ date } = {}) => workerRequest(
    'toggleLike',
    'POST',
    `/api/calendar/${encodeURIComponent(String(date || '').trim())}/like`
  ),
  setCalendarVendor: ({ dateStr, vendor, mode } = {}) => workerRequest(
    'setCalendarVendor',
    'PUT',
    `/api/admin/calendar/${encodeURIComponent(String(dateStr || '').trim())}`,
    { body: { vendor, mode: calendarMode(vendor, mode) } }
  ),
  setCalendarExtraVendor: ({ dateStr, vendor, mode } = {}) => workerRequest(
    'setCalendarExtraVendor',
    'PUT',
    `/api/admin/calendar/${encodeURIComponent(String(dateStr || '').trim())}/extra-vendor`,
    { body: { vendor, mode: calendarMode(vendor, mode) } }
  ),
  removeCalendarExtraVendor: ({ dateStr, vendor } = {}) => workerRequest(
    'removeCalendarExtraVendor',
    'DELETE',
    `/api/admin/calendar/${encodeURIComponent(String(dateStr || '').trim())}/extra-vendor`,
    { query: { vendor } }
  ),
  submitOrder: ({ pickup_floor, target_date, items, note, targetUserId, vendor, idempotencyKey } = {}) => workerRequest(
    'submitOrder',
    'POST',
    '/api/orders',
    {
      extraHeaders: { 'Idempotency-Key': String(idempotencyKey || '').trim() },
      body: {
        targetDate: target_date,
        ...(targetUserId ? { targetUserId } : {}),
        ...(vendor ? { vendor } : {}),
        pickupFloor: pickup_floor,
        replaceExisting: true,
        items: Array.isArray(items)
          ? items.map(({ item_id, menu_item_id, quantity }) => ({
            ...(menu_item_id !== undefined ? { menu_item_id } : {}),
            ...(item_id !== undefined ? { item_id } : {}),
            quantity
          }))
          : [],
        note
      }
    }
  ),
  cancelOrder: ({ orderId, targetUserId, idempotencyKey } = {}) => workerRequest(
    'cancelOrder',
    'POST',
    `/api/orders/${encodeURIComponent(String(orderId || '').trim())}/cancel`,
    {
      extraHeaders: { 'Idempotency-Key': String(idempotencyKey || '').trim() },
      ...(targetUserId ? { body: { targetUserId } } : {})
    }
  ),
  topUpBalance: ({ targetUserId, amount, topupMethod, note, idempotencyKey } = {}) => workerRequest(
    'topUpBalance',
    'POST',
    '/api/admin/balances/top-up',
    {
      extraHeaders: { 'Idempotency-Key': String(idempotencyKey || '').trim() },
      body: { targetUserId, amount, topupMethod, note }
    }
  )
});

export const createApiClient = ({
  env = {},
  authClient,
  gasApi = null,
  fetchImpl = globalThis.fetch,
  sessionStore = null
} = {}) => {
  if (!authClient || typeof authClient.getAccessToken !== 'function') {
    throw new ApiConfigurationError('AUTH_CLIENT_MISSING', 'An auth client is required.');
  }

  const config = resolveApiTransportConfig(env, { isMock: Boolean(authClient.isMock) });
  if (config.transport !== API_TRANSPORTS.WORKER) {
    if (!gasApi || typeof gasApi.get !== 'function' || typeof gasApi.post !== 'function') {
      throw new ApiConfigurationError('GAS_API_MISSING', 'A GAS API adapter is required.');
    }
    return Object.freeze({
      transport: config.transport,
      ...createGasOperations({ gasApi, authClient })
    });
  }

  if (typeof fetchImpl !== 'function') {
    throw new ApiConfigurationError('FETCH_UNAVAILABLE', 'A fetch implementation is required.');
  }

  const workerRequest = createWorkerRequest({
    baseUrl: config.workerApiUrl,
    authClient,
    sessionStore,
    fetchImpl
  });
  return Object.freeze({
    transport: config.transport,
    ...createWorkerOperations({ workerRequest })
  });
};

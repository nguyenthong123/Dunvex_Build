import React, { useEffect, useState, useCallback } from 'react';
import { isNativeApp } from '../../utils/platform';
import {
  canDiscardPendingAction,
  clearPendingAction,
  listPendingActions,
  PENDING_ACTION_EVENT,
  recoverPendingAction,
  type PendingActionRecord,
  type RecoverPendingOutcome,
} from '../../services/actionIdempotency';

interface PendingActionRecoveryBannerProps {
  scopePrefixes: string[];
  title?: string;
  onRecovered?: (outcome: RecoverPendingOutcome) => void;
  showToast?: (msg: string, type?: 'success' | 'warning' | 'error' | 'info') => void;
}

type VerifiedServerState = 'unknown' | 'not_found' | 'committed' | 'error' | 'conflict';

export const PendingActionRecoveryBanner: React.FC<PendingActionRecoveryBannerProps> = ({
  scopePrefixes,
  title = 'Phát hiện thao tác chưa xác nhận từ phiên trước',
  onRecovered,
  showToast,
}) => {
  if (isNativeApp()) return null;

  const [pendingList, setPendingList] = useState<Array<{ scope: string; record: PendingActionRecord }>>([]);
  const [busyScope, setBusyScope] = useState<string | null>(null);
  const [readyToReplayScope, setReadyToReplayScope] = useState<string | null>(null);
  const [confirmDiscardScope, setConfirmDiscardScope] = useState<string | null>(null);
  const [verifiedState, setVerifiedState] = useState<Record<string, VerifiedServerState>>({});
  const [statusMessage, setStatusMessage] = useState<Record<string, string>>({});

  const refreshPending = useCallback(() => {
    setPendingList(listPendingActions(scopePrefixes));
  }, [scopePrefixes]);

  useEffect(() => {
    refreshPending();
    const handler = () => refreshPending();
    window.addEventListener(PENDING_ACTION_EVENT, handler);
    window.addEventListener('storage', handler);
    return () => {
      window.removeEventListener(PENDING_ACTION_EVENT, handler);
      window.removeEventListener('storage', handler);
    };
  }, [refreshPending]);

  if (pendingList.length === 0) return null;

  const handleCheckStatus = async (scope: string, record: PendingActionRecord) => {
    if (busyScope) return;
    setBusyScope(scope);
    setConfirmDiscardScope(null);
    try {
      const res = await recoverPendingAction(scope, { allowReplay: false });
      if (res.outcome === 'already_committed') {
        setVerifiedState((prev) => ({ ...prev, [scope]: 'committed' }));
        setStatusMessage((prev) => ({ ...prev, [scope]: res.message }));
        showToast?.(res.message, 'success');
        onRecovered?.(res);
      } else if (res.outcome === 'missing_operations' && res.serverStatus === 'committed') {
        setVerifiedState((prev) => ({ ...prev, [scope]: 'committed' }));
        setStatusMessage((prev) => ({ ...prev, [scope]: res.message }));
        showToast?.(res.message, 'warning');
        onRecovered?.(res);
      } else if (res.outcome === 'awaiting_user_confirmation') {
        setVerifiedState((prev) => ({ ...prev, [scope]: 'not_found' }));
        setReadyToReplayScope(scope);
        const msg =
          record.submissionState === 'submitted_or_unknown'
            ? 'Tại thời điểm kiểm tra máy chủ chưa ghi nhận (yêu cầu cũ có thể vẫn đang chạy). Bạn có thể gửi lại an toàn với cùng mã thao tác.'
            : 'Thao tác chưa được gửi lên máy chủ. Bạn có thể gửi lại với cùng mã thao tác hoặc hủy bản nháp.';
        setStatusMessage((prev) => ({ ...prev, [scope]: msg }));
      } else if (res.outcome === 'missing_operations' && res.serverStatus === 'not_found') {
        setVerifiedState((prev) => ({ ...prev, [scope]: 'not_found' }));
        const msg =
          record.submissionState === 'submitted_or_unknown'
            ? 'Yêu cầu cũ có thể vẫn đang được xử lý trên máy chủ và thiếu dữ liệu lệnh để gửi lại. Không thể tự hủy; vui lòng kiểm tra lại sau ít giây hoặc đối chiếu dữ liệu thủ công.'
            : res.message;
        setStatusMessage((prev) => ({ ...prev, [scope]: msg }));
        showToast?.(msg, 'warning');
      } else if (res.outcome === 'idempotency_conflict') {
        setVerifiedState((prev) => ({ ...prev, [scope]: 'conflict' }));
        setStatusMessage((prev) => ({ ...prev, [scope]: res.message }));
        showToast?.(res.message, 'error');
      } else if (res.outcome === 'check_failed') {
        setVerifiedState((prev) => ({ ...prev, [scope]: 'error' }));
        setStatusMessage((prev) => ({ ...prev, [scope]: res.message }));
        showToast?.(res.message, 'warning');
      }
      refreshPending();
    } finally {
      setBusyScope(null);
    }
  };

  const handleConfirmReplay = async (scope: string) => {
    if (busyScope) return;
    setBusyScope(scope);
    setConfirmDiscardScope(null);
    try {
      const res = await recoverPendingAction(scope, { allowReplay: true });
      if (res.outcome === 'replayed_and_committed' || res.outcome === 'already_committed') {
        setReadyToReplayScope(null);
        setVerifiedState((prev) => ({ ...prev, [scope]: 'committed' }));
        showToast?.(res.message, 'success');
        onRecovered?.(res);
      } else if (res.outcome === 'missing_operations' && res.serverStatus === 'committed') {
        setReadyToReplayScope(null);
        setVerifiedState((prev) => ({ ...prev, [scope]: 'committed' }));
        showToast?.(res.message, 'warning');
        onRecovered?.(res);
      } else if (res.outcome === 'idempotency_conflict') {
        setVerifiedState((prev) => ({ ...prev, [scope]: 'conflict' }));
        setStatusMessage((prev) => ({ ...prev, [scope]: res.message }));
        showToast?.(res.message, 'error');
      } else if (res.outcome !== 'none') {
        setVerifiedState((prev) => ({ ...prev, [scope]: 'error' }));
        setStatusMessage((prev) => ({ ...prev, [scope]: res.message }));
        showToast?.(res.message, 'warning');
      }
      refreshPending();
    } finally {
      setBusyScope(null);
    }
  };

  const handleConfirmDiscard = (scope: string, record: PendingActionRecord) => {
    // Only 'prepared' actions (never sent to server) can ever be discarded!
    if (!canDiscardPendingAction(record)) return;
    clearPendingAction(scope);
    setReadyToReplayScope(null);
    setConfirmDiscardScope(null);
    refreshPending();
    showToast?.('Đã hủy bản nháp thao tác chưa gửi.', 'info');
  };

  return (
    <div className="mb-4 rounded-2xl border border-amber-300 bg-amber-50 p-4 text-amber-950 shadow-sm dark:border-amber-700/60 dark:bg-amber-950/30 dark:text-amber-100">
      <div className="flex flex-col gap-3">
        <div className="flex items-start justify-between gap-2">
          <div>
            <p className="text-sm font-bold">{title}</p>
            <p className="text-xs opacity-80">
              Vui lòng kiểm tra trạng thái trên máy chủ hoặc gửi lại cùng mã thao tác để tránh ghi trùng dữ liệu.
            </p>
          </div>
        </div>

        {pendingList.map(({ scope, record }) => {
          const isBusy = busyScope === scope;
          const isReadyReplay = readyToReplayScope === scope;
          const isConfirmingDiscard = confirmDiscardScope === scope;
          const isPreparedOnly = canDiscardPendingAction(record);
          const canDiscard = isPreparedOnly && verifiedState[scope] === 'not_found';
          const msg = statusMessage[scope];
          return (
            <div
              key={scope}
              className="flex flex-col gap-2 rounded-xl border border-amber-200 bg-white/80 p-3 text-xs dark:border-amber-800/50 dark:bg-slate-900/60"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono font-semibold text-amber-800 dark:text-amber-300">
                    {record.actionId}
                  </span>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                      isPreparedOnly
                        ? 'bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-200'
                        : 'bg-amber-200 text-amber-900 dark:bg-amber-900/60 dark:text-amber-200'
                    }`}
                  >
                    {isPreparedOnly ? 'Chưa gửi (bản nháp)' : 'Đã/có thể đã gửi (khóa hủy)'}
                  </span>
                </div>
                <span className="opacity-70">{record.fixedTimestamp}</span>
              </div>
              {msg && <p className="font-medium text-amber-900 dark:text-amber-200">{msg}</p>}

              {isConfirmingDiscard && canDiscard ? (
                <div className="flex flex-col gap-2 rounded-lg border border-rose-200 bg-rose-50 p-2.5 text-rose-900 dark:border-rose-800/50 dark:bg-rose-950/40 dark:text-rose-200">
                  <p className="font-semibold">
                    Thao tác này chưa từng được gửi lên máy chủ. Bạn có chắc chắn muốn hủy bản nháp này không?
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => handleConfirmDiscard(scope, record)}
                      className="rounded-lg bg-rose-600 px-3 py-1.5 font-bold text-white hover:bg-rose-700 disabled:opacity-50"
                    >
                      Xác nhận hủy bản nháp
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => setConfirmDiscardScope(null)}
                      className="rounded-lg border border-slate-300 px-3 py-1.5 font-semibold text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-200"
                    >
                      Quay lại
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {!isReadyReplay ? (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => handleCheckStatus(scope, record)}
                      className="rounded-lg bg-amber-600 px-3 py-1.5 font-bold text-white hover:bg-amber-700 disabled:opacity-50"
                    >
                      {isBusy ? 'Đang kiểm tra...' : 'Kiểm tra trạng thái máy chủ'}
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => handleConfirmReplay(scope)}
                      className="rounded-lg bg-emerald-600 px-3 py-1.5 font-bold text-white hover:bg-emerald-700 disabled:opacity-50"
                    >
                      {isBusy ? 'Đang gửi lại...' : 'Xác nhận gửi lại cùng mã thao tác'}
                    </button>
                  )}
                  {canDiscard && (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => setConfirmDiscardScope(scope)}
                      className="rounded-lg border border-amber-300 px-3 py-1.5 font-semibold text-amber-900 hover:bg-amber-100 disabled:opacity-50 dark:border-amber-700 dark:text-amber-200"
                    >
                      Hủy bản nháp chưa gửi
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};

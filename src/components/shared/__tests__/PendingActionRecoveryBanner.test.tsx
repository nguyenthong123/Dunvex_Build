// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import * as apiClient from '../../../services/apiClient';
import {
  beginOrReuseAction,
  clearPendingAction,
  computeOperationsHash,
  getPendingAction,
  markPendingActionSubmitted,
  PendingActionConflictError,
  savePendingBatchOperations,
} from '../../../services/actionIdempotency';
import { PendingActionRecoveryBanner } from '../PendingActionRecoveryBanner';

describe('PendingActionRecoveryBanner UI integration', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    clearPendingAction('payment_create');
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
    clearPendingAction('payment_create');
    window.sessionStorage.clear();
  });

  it('1. Blocks discarding before server check, and when server already committed clears pending + calls onRecovered without replay', async () => {
    const action = beginOrReuseAction('payment_create', { customerId: 'c1', amount: 500 });
    const ops = [{ type: 'create' as const, collection: 'payments', id: 'pay1', data: { amount: 500 } }];
    savePendingBatchOperations('payment_create', ops);
    const hash = await computeOperationsHash(ops);

    const checkSpy = vi.spyOn(apiClient, 'checkBatchIdempotency').mockResolvedValue({
      exists: true,
      status: 'committed',
      actionId: action.actionId,
      payloadHash: hash,
    });
    const batchSpy = vi.spyOn(apiClient, 'batchWrite').mockResolvedValue({ success: true });
    const onRecovered = vi.fn();
    const showToast = vi.fn();

    render(
      <PendingActionRecoveryBanner
        scopePrefixes={['payment_create']}
        onRecovered={onRecovered}
        showToast={showToast}
      />,
    );

    // Before checking server: discard button must NOT exist
    expect(screen.queryByRole('button', { name: /Hủy thao tác đang chờ/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /bỏ qua/i })).toBeNull();

    // Creating a new action with different payload is blocked while pending exists
    expect(() =>
      beginOrReuseAction('payment_create', { customerId: 'c1', amount: 999 }),
    ).toThrowError(PendingActionConflictError);

    const btn = await screen.findByRole('button', { name: /Kiểm tra trạng thái máy chủ/i });
    fireEvent.click(btn);

    await waitFor(() => expect(onRecovered).toHaveBeenCalledTimes(1));
    expect(checkSpy).toHaveBeenCalledTimes(1);
    expect(batchSpy).not.toHaveBeenCalled();
    expect(getPendingAction('payment_create')).toBeNull();
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining('đã được lưu'), 'success');
  });

  it('2. When server did NOT commit: requires explicit user confirmation before replaying, and prevents double-click replay', async () => {
    const action = beginOrReuseAction('payment_create', { customerId: 'c1', amount: 700 });
    const ops = [{ type: 'create' as const, collection: 'payments', id: 'pay2', data: { amount: 700 } }];
    savePendingBatchOperations('payment_create', ops);

    vi.spyOn(apiClient, 'checkBatchIdempotency').mockResolvedValue({
      exists: false,
      status: 'not_found',
      actionId: action.actionId,
    });
    const batchSpy = vi.spyOn(apiClient, 'batchWrite').mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve({ success: true }), 30)),
    );
    const onRecovered = vi.fn();

    render(
      <PendingActionRecoveryBanner
        scopePrefixes={['payment_create']}
        onRecovered={onRecovered}
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: /Kiểm tra trạng thái máy chủ/i }));

    // Must NOT have replayed yet — must ask user confirmation first
    const confirmBtn = await screen.findByRole('button', { name: /Xác nhận gửi lại cùng mã thao tác/i });
    expect(batchSpy).not.toHaveBeenCalled();

    // Double-click confirm -> only 1 replay sent with same actionId
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);

    await waitFor(() => expect(onRecovered).toHaveBeenCalledTimes(1));
    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect(batchSpy).toHaveBeenCalledWith(ops, { idempotencyKey: action.actionId });
    expect(getPendingAction('payment_create')).toBeNull();
  });

  it('3. When server is unreachable: keeps pending intact, shows retry guidance, and does NOT allow discarding pending', async () => {
    beginOrReuseAction('payment_create', { customerId: 'c1', amount: 300 });
    savePendingBatchOperations('payment_create', [
      { type: 'create', collection: 'payments', id: 'pay3', data: { amount: 300 } },
    ]);

    vi.spyOn(apiClient, 'checkBatchIdempotency').mockRejectedValue(new Error('Network offline'));
    const showToast = vi.fn();

    render(
      <PendingActionRecoveryBanner
        scopePrefixes={['payment_create']}
        showToast={showToast}
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: /Kiểm tra trạng thái máy chủ/i }));

    await waitFor(() => expect(showToast).toHaveBeenCalled());
    expect(getPendingAction('payment_create')).not.toBeNull();
    expect(screen.getByText(/Không thể kiểm tra trạng thái trên máy chủ/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Hủy thao tác đang chờ/i })).toBeNull();
  });

  it('4. When prepared (never sent) and server has not_found: allows explicit confirmed draft discard', async () => {
    const action = beginOrReuseAction('payment_create', { customerId: 'c1', amount: 400 });

    vi.spyOn(apiClient, 'checkBatchIdempotency').mockResolvedValue({
      exists: false,
      status: 'not_found',
      actionId: action.actionId,
    });

    render(<PendingActionRecoveryBanner scopePrefixes={['payment_create']} />);

    fireEvent.click(await screen.findByRole('button', { name: /Kiểm tra trạng thái máy chủ/i }));

    await waitFor(() =>
      expect(screen.getByText(/thiếu dữ liệu lệnh để gửi lại tự động/i)).toBeTruthy(),
    );
    expect(getPendingAction('payment_create')).not.toBeNull();

    // User clicks discard -> must see explicit confirmation step before clearing
    fireEvent.click(screen.getByRole('button', { name: /Hủy bản nháp chưa gửi/i }));
    expect(getPendingAction('payment_create')).not.toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Xác nhận hủy bản nháp/i }));
    expect(getPendingAction('payment_create')).toBeNull();
  });

  it('5. When server payloadHash differs (IDEMPOTENCY_CONFLICT): keeps pending, warns user, and blocks discard', async () => {
    const action = beginOrReuseAction('payment_create', { customerId: 'c1', amount: 900 });
    savePendingBatchOperations('payment_create', [
      { type: 'create', collection: 'payments', id: 'pay9', data: { amount: 900 } },
    ]);

    vi.spyOn(apiClient, 'checkBatchIdempotency').mockResolvedValue({
      exists: true,
      status: 'committed',
      actionId: action.actionId,
      payloadHash: 'different_server_hash_123',
    });

    render(<PendingActionRecoveryBanner scopePrefixes={['payment_create']} />);

    fireEvent.click(await screen.findByRole('button', { name: /Kiểm tra trạng thái máy chủ/i }));

    await waitFor(() =>
      expect(screen.getByText(/IDEMPOTENCY_CONFLICT/i)).toBeTruthy(),
    );
    expect(getPendingAction('payment_create')).not.toBeNull();
    expect(screen.queryByRole('button', { name: /Hủy thao tác đang chờ/i })).toBeNull();
  });

  it('6. When pending lacks operations but server confirms committed: clears pending AND calls onRecovered to refresh screen', async () => {
    const action = beginOrReuseAction('payment_create', { customerId: 'c1', amount: 450 });

    vi.spyOn(apiClient, 'checkBatchIdempotency').mockResolvedValue({
      exists: true,
      status: 'committed',
      actionId: action.actionId,
      payloadHash: 'some_hash',
    });
    const onRecovered = vi.fn();
    const showToast = vi.fn();

    render(
      <PendingActionRecoveryBanner
        scopePrefixes={['payment_create']}
        onRecovered={onRecovered}
        showToast={showToast}
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: /Kiểm tra trạng thái máy chủ/i }));

    await waitFor(() => expect(onRecovered).toHaveBeenCalledTimes(1));
    expect(getPendingAction('payment_create')).toBeNull();
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining('không có snapshot chi tiết'), 'warning');
  });

  it('7. When submissionState is submitted_or_unknown and server returns not_found: NEVER allows discard (prevents duplicate with in-flight POST)', async () => {
    const action = beginOrReuseAction('payment_create', { customerId: 'c1', amount: 880 });
    markPendingActionSubmitted('payment_create');

    vi.spyOn(apiClient, 'checkBatchIdempotency').mockResolvedValue({
      exists: false,
      status: 'not_found',
      actionId: action.actionId,
    });

    render(<PendingActionRecoveryBanner scopePrefixes={['payment_create']} />);

    fireEvent.click(await screen.findByRole('button', { name: /Kiểm tra trạng thái máy chủ/i }));

    await waitFor(() =>
      expect(screen.getByText(/Không thể tự hủy/i)).toBeTruthy(),
    );
    expect(screen.queryByRole('button', { name: /Hủy/i })).toBeNull();
    expect(getPendingAction('payment_create')).not.toBeNull();
    expect(() =>
      beginOrReuseAction('payment_create', { customerId: 'c1', amount: 999 }),
    ).toThrowError(PendingActionConflictError);
  });
});

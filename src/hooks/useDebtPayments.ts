/**
 * Hook quản lý form thanh toán (ghi nhận thu nợ)
 * 🔧 REFACTOR: Extract from Debts.tsx (payment form state, CRUD, image upload)
 */

import { useState, useEffect, useRef } from 'react';
import { useLocation } from 'react-router-dom';
import { auth, db } from '../services/firebase';
import {
  collection,
  addDoc,
  serverTimestamp,
  deleteDoc,
  doc,
  writeBatch,
  increment,
  Timestamp,
} from '../services/firebase';

import { useToast } from '../components/shared/Toast';
import { notifyDebtPaymentEvent } from '../utils/telegramNotify';
import { getTodayString } from '../utils/dateUtils';
import {
  beginOrReuseAction,
  classifyBatchError,
  clearPendingAction,
  getStableActionDocId,
} from '../services/actionIdempotency';


export interface PaymentData {
  customerId: string;
  customerName: string;
  amount: number;
  date: string;
  note: string;
  paymentMethod: string;
  proofImage: string;
}

export interface UseDebtPaymentsParams {
  ownerId: string;
  ownerEmail: string;
  payments: any[];
  customers: any[];
  showToast: (message: string, type: 'success' | 'error' | 'warning') => void;
  setHistoryCurrentPage: React.Dispatch<React.SetStateAction<number>>;
}

export function useDebtPayments({
  ownerId,
  ownerEmail,
  payments,
  customers,
  showToast,
  setHistoryCurrentPage,
}: UseDebtPaymentsParams) {
  const { showConfirm } = useToast();
  // ── Modal visibility ─────────────────────────────────────
  const [showPaymentForm, setShowPaymentForm] = useState(false);
  const [showPaymentCustomerResults, setShowPaymentCustomerResults] = useState(false);
  const [showPaymentDetail, setShowPaymentDetail] = useState(false);

  // ── Form state ───────────────────────────────────────────
  const [paymentData, setPaymentData] = useState<PaymentData>({
    customerId: '',
    customerName: '',
    amount: 0,
    date: getTodayString(),
    note: '',
    paymentMethod: 'Tiền mặt',
    proofImage: '',
  });

  const [uploadingPaymentImage, setUploadingPaymentImage] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // ── Customer search in form ──────────────────────────────
  const [paymentCustomerSearchQuery, setPaymentCustomerSearchQuery] = useState('');
  const paymentCustomerRef = useRef<HTMLDivElement>(null!);

  // ── Edit / detail ────────────────────────────────────────
  const [editingPaymentId, setEditingPaymentId] = useState<string | null>(null);
  const [selectedPayment, setSelectedPayment] = useState<any>(null);

  const location = useLocation();

  // ── Click-outside listener for customer search dropdown ──
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (
        paymentCustomerRef.current &&
        !paymentCustomerRef.current.contains(event.target as Node)
      ) {
        setShowPaymentCustomerResults(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // ── URL param: ?payment=true ─────────────────────────────
  useEffect(() => {
    const { search, state } = location;
    const params = new URLSearchParams(search);
    if (params.get('payment') === 'true' || state?.payment) {
      setShowPaymentForm(true);
      if (state?.prefillData) {
        setPaymentData((prev) => ({
          ...prev,
          ...state.prefillData,
        }));
      }
      // Xóa state để tránh mở lại modal khi reload
      if (state) {
        window.history.replaceState({}, document.title);
      }
    }
  }, [location]);

  // ── Image upload handler ─────────────────────────────────
  const handlePaymentImageUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setUploadingPaymentImage(true);
    try {
      const { uploadImageToVPS } = await import('../utils/vpsUpload');
      const url = await uploadImageToVPS(file);
      if (url) {
        setPaymentData((prev) => ({ ...prev, proofImage: url }));
      }
    } catch (error: any) {
      showToast(`Lỗi xử lý tệp: ${error.message}`, 'error');
    } finally {
      setUploadingPaymentImage(false);
    }
  };

  // ── Record / Edit payment ────────────────────────────────
  const handleRecordPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    const custName = (paymentData.customerName || '').trim();
    if (!custName || !paymentData.amount) {
      showToast('Vui lòng nhập đầy đủ thông tin khách hàng và số tiền', 'warning');
      return;
    }

    let resolvedCustomerId = paymentData.customerId;
    if (!resolvedCustomerId) {
      const matchedCust = customers.find(
        (c) => (c.name || '').trim().toLowerCase() === custName.toLowerCase(),
      );
      resolvedCustomerId = matchedCust ? matchedCust.id : `guest_${custName}`;
    }

    const finalPaymentData = {
      ...paymentData,
      customerId: resolvedCustomerId,
      customerName: custName,
    };

    setIsSubmitting(true);
    const actionScope = editingPaymentId ? `payment_edit:${editingPaymentId}` : 'payment_create';
    try {
      const existingPayment = editingPaymentId
        ? payments.find((p) => p.id === editingPaymentId)
        : null;
      const oldAmount = Number(existingPayment?.amount) || 0;
      const newAmount = Number(finalPaymentData.amount) || 0;
      const oldCustomerId = String(existingPayment?.customerId || '');
      const diffAmount = editingPaymentId ? newAmount - oldAmount : newAmount;

      const action = beginOrReuseAction(actionScope, {
        editingPaymentId: editingPaymentId || null,
        oldAmount,
        oldCustomerId,
        finalPaymentData,
      });
      const batch = writeBatch(db, { idempotencyKey: action.actionId, pendingScope: actionScope });

      let newPaymentId = editingPaymentId;

      if (editingPaymentId) {
        batch.update(doc(db, 'payments', editingPaymentId), {
          ...finalPaymentData,
          updatedAt: action.fixedTimestamp,
        });

        // Log Update Payment
        const auditRef = doc(db, 'audit_logs', getStableActionDocId(actionScope, action, 'audit'));
        batch.set(auditRef, {
          action: 'Cập nhật phiếu thu',
          user: auth.currentUser?.displayName || auth.currentUser?.email || 'Nhân viên',
          userId: auth.currentUser?.uid || '',
          ownerId: ownerId,
          details: `Đã cập nhật thu ${paymentData.amount.toLocaleString('vi-VN')} đ từ ${paymentData.customerName}`,
          createdAt: action.fixedTimestamp,
        });
      } else {
        const paymentId = getStableActionDocId(actionScope, action, 'payment');
        const paymentRef = doc(db, 'payments', paymentId);
        newPaymentId = paymentId;
        batch.set(paymentRef, {
          ...finalPaymentData,
          createdAt: action.fixedTimestamp,
          ownerId: ownerId,
          ownerEmail: ownerEmail,
          createdBy: auth.currentUser?.uid,
          createdByEmail: auth.currentUser?.email,
        });

        // Log New Payment
        const auditRef = doc(db, 'audit_logs', getStableActionDocId(actionScope, action, 'audit'));
        batch.set(auditRef, {
          action: 'Ghi nhận thu nợ',
          user: auth.currentUser?.displayName || auth.currentUser?.email || 'Nhân viên',
          userId: auth.currentUser?.uid || '',
          ownerId: ownerId,
          details: `Đã thu ${finalPaymentData.amount.toLocaleString('vi-VN')} đ từ ${finalPaymentData.customerName}`,
          createdAt: action.fixedTimestamp,
        });
      }

      // Update Debt (chỉ cho khách có thật, bỏ qua "Khách vãng lai")
      const isCustomerChanged =
        Boolean(editingPaymentId) &&
        Boolean(oldCustomerId) &&
        oldCustomerId !== resolvedCustomerId;

      if (isCustomerChanged) {
        if (!oldCustomerId.startsWith('guest_') && oldAmount !== 0) {
          batch.update(doc(db, 'customers', oldCustomerId), {
            debt: increment(oldAmount),
            totalDebt: increment(oldAmount),
            totalPaymentsAmount: increment(-oldAmount),
            updatedAt: action.fixedTimestamp,
          });
          const revDebtRef = doc(db, 'debts', getStableActionDocId(actionScope, action, 'debt_rev'));
          batch.set(revDebtRef, {
            customerId: oldCustomerId,
            customerName: existingPayment?.customerName || '',
            type: 'payment_reversal',
            amount: Math.abs(oldAmount),
            paymentId: newPaymentId || '',
            method: finalPaymentData.paymentMethod || 'Chuyển khoản',
            note: `Đổi khách phiếu thu - hoàn nợ khách cũ sang ${finalPaymentData.customerName}`,
            ownerId: ownerId || '',
            createdBy: auth.currentUser?.uid || '',
            createdAt: action.fixedTimestamp,
          });
        }
        if (resolvedCustomerId && !resolvedCustomerId.startsWith('guest_') && newAmount !== 0) {
          batch.update(doc(db, 'customers', resolvedCustomerId), {
            debt: increment(-newAmount),
            totalDebt: increment(-newAmount),
            totalPaymentsAmount: increment(newAmount),
            updatedAt: action.fixedTimestamp,
          });
          const newDebtRef = doc(db, 'debts', getStableActionDocId(actionScope, action, 'debt_new'));
          batch.set(newDebtRef, {
            customerId: resolvedCustomerId,
            customerName: finalPaymentData.customerName,
            type: 'payment',
            amount: Math.abs(newAmount),
            paymentId: newPaymentId || '',
            method: finalPaymentData.paymentMethod || 'Chuyển khoản',
            note: finalPaymentData.note || 'Đổi khách phiếu thu - ghi nhận thu nợ',
            ownerId: ownerId || '',
            createdBy: auth.currentUser?.uid || '',
            createdAt: action.fixedTimestamp,
          });
        }
      } else if (resolvedCustomerId && diffAmount !== 0 && !resolvedCustomerId.startsWith('guest_')) {
        batch.update(doc(db, 'customers', resolvedCustomerId), {
          debt: increment(-diffAmount),
          totalDebt: increment(-diffAmount),
          totalPaymentsAmount: increment(diffAmount),
          updatedAt: action.fixedTimestamp,
        });
        const debtRef = doc(db, 'debts', getStableActionDocId(actionScope, action, 'debt_entry'));
        batch.set(debtRef, {
          customerId: resolvedCustomerId,
          customerName: finalPaymentData.customerName,
          type: diffAmount > 0 ? 'payment' : 'payment_reversal',
          amount: Math.abs(diffAmount),
          paymentId: newPaymentId || '',
          method: finalPaymentData.paymentMethod || 'Chuyển khoản',
          note:
            diffAmount > 0
              ? finalPaymentData.note || 'Ghi nhận thu nợ'
              : `Điều chỉnh giảm phiếu thu: ${finalPaymentData.note || ''}`.trim(),
          ownerId: ownerId || '',
          createdBy: auth.currentUser?.uid || '',
          createdAt: action.fixedTimestamp,
        });
      }

      await batch.commit();
      clearPendingAction(actionScope);

      // Gửi thông báo Telegram & n8n
      notifyDebtPaymentEvent(ownerId, {
        customerName: paymentData.customerName,
        amount: Number(paymentData.amount || 0),
        paymentMethod: paymentData.paymentMethod || 'Tiền mặt',
        collectorName: auth.currentUser?.displayName || auth.currentUser?.email || 'Nhân viên',
        note: paymentData.note
      }).catch(() => {});

      showToast(
        editingPaymentId ? 'Cập nhật phiếu thu thành công' : 'Ghi nhận thu nợ thành công',
        'success',
      );

      setShowPaymentForm(false);
      setEditingPaymentId(null);
      setHistoryCurrentPage(1);
      setPaymentData({
        customerId: '',
        customerName: '',
        amount: 0,
        date: getTodayString(),
        note: '',
        paymentMethod: 'Tiền mặt',
        proofImage: '',
      });
    } catch (error: any) {
      const classified = classifyBatchError(error);
      if (classified.shouldClearPending) {
        clearPendingAction(actionScope);
      }
      showToast(
        classified.message,
        classified.category === 'NETWORK_OR_UNKNOWN' ? 'error' : 'warning',
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  // ── Delete payment ───────────────────────────────────────
  const handleDeletePayment = async (id: string) => {
    showConfirm(
      'Xóa phiếu thu',
      'Bạn có chắc chắn muốn xóa phiếu thu này? Hành động này sẽ cập nhật lại dư nợ của khách hàng.',
      async () => {
        try {
          const paymentToDelete = payments.find((p) => p.id === id);
          const targetCustomerId = paymentToDelete?.customerId;
          const customerExists =
            targetCustomerId && customers.some((c) => c.id === targetCustomerId);

          if (
            paymentToDelete &&
            customerExists &&
            !String(targetCustomerId).startsWith('guest_')
          ) {
            const delScope = `payment_delete:${id}`;
            const delAction = beginOrReuseAction(delScope, { id });
            const batch = writeBatch(db, { idempotencyKey: delAction.actionId, pendingScope: delScope });
            batch.delete(doc(db, 'payments', id));
            const auditRef = doc(db, 'audit_logs', getStableActionDocId(delScope, delAction, 'audit'));
            batch.set(auditRef, {
              action: 'Xóa phiếu thu',
              user: auth.currentUser?.displayName || auth.currentUser?.email || 'Nhân viên',
              userId: auth.currentUser?.uid || '',
              ownerId: ownerId,
              details: `Đã xóa phiếu thu ${(paymentToDelete.amount || 0).toLocaleString('vi-VN')} đ của ${paymentToDelete.customerName || 'Khách hàng'}`,
              createdAt: delAction.fixedTimestamp,
            });
            try {
              await batch.commit();
              clearPendingAction(delScope);
            } catch (delErr: any) {
              const classified = classifyBatchError(delErr);
              if (classified.shouldClearPending) {
                clearPendingAction(delScope);
              }
              throw delErr;
            }
          } else {
            await deleteDoc(doc(db, 'payments', id));
            if (paymentToDelete) {
              try {
                await addDoc(collection(db, 'audit_logs'), {
                  action: 'Xóa phiếu thu',
                  user: auth.currentUser?.displayName || auth.currentUser?.email || 'Nhân viên',
                  userId: auth.currentUser?.uid || '',
                  ownerId: ownerId,
                  details: `Đã xóa phiếu thu ${(paymentToDelete.amount || 0).toLocaleString('vi-VN')} đ của ${paymentToDelete.customerName || 'Khách hàng'}`,
                  createdAt: serverTimestamp(),
                });
              } catch (logErr) {
                console.warn('Audit log error:', logErr);
              }
            }
          }

          showToast('Đã xóa phiếu thu thành công', 'success');
        } catch (error: any) {
          console.error('Delete payment error:', error);
          showToast('Lỗi khi xóa phiếu thu: ' + (error.message || ''), 'error');
        }
      }
    );
  };

  return {
    // Modal visibility
    showPaymentForm,
    setShowPaymentForm,
    showPaymentDetail,
    setShowPaymentDetail,
    // Form state
    paymentData,
    setPaymentData,
    isSubmitting,
    uploadingPaymentImage,
    // Customer search
    showPaymentCustomerResults,
    setShowPaymentCustomerResults,
    paymentCustomerSearchQuery,
    setPaymentCustomerSearchQuery,
    paymentCustomerRef,
    // Edit / detail
    editingPaymentId,
    setEditingPaymentId,
    selectedPayment,
    setSelectedPayment,
    // Handlers
    handleRecordPayment,
    handleDeletePayment,
    handlePaymentImageUpload,
  };
}

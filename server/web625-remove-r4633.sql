-- WEB-625: go dung 1 dong trung guest_debt_..._r4633 (4.811.000) tren Core
-- tenant Nhat Dang. Idempotent: chay lai khong doi (marker event_id +
-- dieu kien is_deleted=0). Khong adjustment/them data: chi soft-delete
-- dong trung, tru current_debt dung so trung, ghi sync_journal DELETE +
-- customers UPSERT de client pull delta ve dung so.
BEGIN IMMEDIATE;

-- 1) Journal DELETE debts_ledger (payload = ban ghi goc, is_deleted=true)
INSERT INTO sync_journal(event_id,id,user_id,device_id,entity_type,entity_id,action,payload,created_at)
SELECT 'web625-remove-r4633:debts_ledger', '', j.user_id, j.device_id,
       'debts_ledger', d.id, 'DELETE',
       json_set(j.payload, '$.is_deleted', json('true'),
                '$.deleted_at', strftime('%Y-%m-%dT%H:%M:%fZ','now'),
                '$.updated_at', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
       strftime('%Y-%m-%dT%H:%M:%fZ','now')
FROM debts_ledger d
JOIN sync_journal j ON j.entity_type='debts_ledger' AND j.entity_id=d.id AND j.action='UPSERT'
WHERE d.id='guest_debt_order_create_207d55b5-54f5-41ce-a183-5417ffa86bd5_order_d0716e80_r4633'
  AND d.customer_id='guest_ANH THINH KHACH DAK RMANG'
  AND d.transaction_type='RECEIVABLE' AND d.amount=4811000 AND d.is_deleted=0
  AND NOT EXISTS (SELECT 1 FROM sync_journal m WHERE m.event_id='web625-remove-r4633:debts_ledger')
ORDER BY j.cursor_seq DESC LIMIT 1;

-- 2) Tru current_debt dung 4.811.000 (chi khi dong trung con active)
UPDATE customers
SET current_debt = current_debt - 4811000,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE id='guest_ANH THINH KHACH DAK RMANG'
  AND EXISTS (SELECT 1 FROM debts_ledger d
              WHERE d.id='guest_debt_order_create_207d55b5-54f5-41ce-a183-5417ffa86bd5_order_d0716e80_r4633'
                AND d.amount=4811000 AND d.is_deleted=0);

-- 3) Journal customers UPSERT voi current_debt moi de client cap nhat
INSERT INTO sync_journal(event_id,id,user_id,device_id,entity_type,entity_id,action,payload,created_at)
SELECT 'web625-remove-r4633:customers', '', j.user_id, j.device_id,
       'customers', c.id, 'UPSERT',
       json_set(j.payload, '$.current_debt', c.current_debt,
                '$.updated_at', c.updated_at),
       strftime('%Y-%m-%dT%H:%M:%fZ','now')
FROM customers c
JOIN sync_journal j ON j.entity_type='customers' AND j.entity_id=c.id AND j.action='UPSERT'
WHERE c.id='guest_ANH THINH KHACH DAK RMANG'
  AND EXISTS (SELECT 1 FROM debts_ledger d
              WHERE d.id='guest_debt_order_create_207d55b5-54f5-41ce-a183-5417ffa86bd5_order_d0716e80_r4633'
                AND d.amount=4811000 AND d.is_deleted=0)
  AND NOT EXISTS (SELECT 1 FROM sync_journal m WHERE m.event_id='web625-remove-r4633:customers')
ORDER BY j.cursor_seq DESC LIMIT 1;

-- 4) Soft-delete dung dong trung
UPDATE debts_ledger
SET is_deleted=1, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE id='guest_debt_order_create_207d55b5-54f5-41ce-a183-5417ffa86bd5_order_d0716e80_r4633'
  AND customer_id='guest_ANH THINH KHACH DAK RMANG'
  AND transaction_type='RECEIVABLE' AND amount=4811000 AND is_deleted=0;

COMMIT;

SELECT 'ANH_THINH' k, current_debt v FROM customers WHERE id='guest_ANH THINH KHACH DAK RMANG'
UNION ALL SELECT 'R4633_ACTIVE', count(*) FROM debts_ledger
  WHERE id LIKE '%_r4633' AND is_deleted=0
UNION ALL SELECT 'CORE_NET', sum(current_debt) FROM customers WHERE is_deleted=0
UNION ALL SELECT 'JOURNAL_MARKERS', count(*) FROM sync_journal
  WHERE event_id LIKE 'web625-remove-r4633:%';

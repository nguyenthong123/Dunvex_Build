import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as XLSX from 'xlsx';

vi.mock('../platform', () => ({
  isNativeApp: vi.fn(),
}));

vi.mock('../../services/apiClient', () => ({
  getCollection: vi.fn(),
}));

vi.mock('../dateUtils', () => ({
  formatDateVN: (d: any) => (d ? '26/10/2026' : ''),
}));

vi.mock('../../services/firebase', () => ({
  db: {},
  collection: vi.fn(),
  getDocs: vi.fn(),
  query: vi.fn(),
  where: vi.fn(),
  doc: vi.fn(),
  getDoc: vi.fn().mockResolvedValue({ exists: () => false }),
  setDoc: vi.fn().mockResolvedValue(undefined),
  addDoc: vi.fn().mockResolvedValue({ id: 'log_1' }),
  serverTimestamp: vi.fn(),
}));

import { isNativeApp } from '../platform';
import { getCollection } from '../../services/apiClient';
import {
  exportLocalDataToExcel,
  formatCustomerRowsForExcel,
  formatProductRowsForExcel,
  formatCustomerDebtSummaryRowsForExcel,
  formatPhoneForExcel,
} from '../excelExport';

function readSheetRows(workbook: XLSX.WorkBook, sheetName: string): Record<string, any>[] {
  const ws = workbook.Sheets[sheetName];
  expect(ws).toBeDefined();
  return XLSX.utils.sheet_to_json(ws, { defval: '' });
}

function readSheetHeaders(workbook: XLSX.WorkBook, sheetName: string): string[] {
  const ws = workbook.Sheets[sheetName];
  expect(ws).toBeDefined();
  const aoa = XLSX.utils.sheet_to_json<string[]>(ws, { header: 1 });
  return aoa[0] || [];
}

describe('Excel Data Export Suite (Full Key Integrity)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isNativeApp).mockReturnValue(false);
  });

  it('should preserve full mixed-case IDs (>8 chars), match keys, and format every business sheet accurately', async () => {
    const custId1 = 'cust_Alpha123456789';
    const custIdDup1 = 'cust_DupOne987654321';
    const custIdDup2 = 'cust_DupTwo987654321';
    const prodId1 = 'prod_Keo3XBond_FullId';
    const prodSourceId = 'prod_SourceWarehouse_001';
    const prodNoSkuId = 'prod_NoSku_FullId123';
    const orderId1 = 'order_FullId_20261026_abc';
    const paymentId1 = 'pay_FullId_MatchedByName';
    const paymentId2 = 'pay_FullId_DupName';
    const paymentId3 = 'pay_FullId_GuestMatched';
    const paymentId4 = 'pay_FullId_GuestUnknown';
    const supplierId1 = 'sup_NhaCungCap_FullId_99';
    const poId1 = 'po_DonNhapHang_FullId_88';

    vi.mocked(getCollection).mockImplementation(async (colName: string) => {
      if (colName === 'customers') {
        return [
          {
            id: custId1,
            name: 'A',
            businessName: 'Cửa hàng Nhôm Kính A',
            phone: 901234567,
            lat: 10.7769,
            lng: 106.7009,
            debt: 5000000,
            creditLimit: 10000000,
            ownerId: 'owner_1',
          },
          {
            id: custIdDup1,
            name: 'Trần Văn Trùng',
            businessName: 'Cơ sở 1',
            phone: '0911111111',
            debt: 0,
            ownerId: 'owner_1',
          },
          {
            id: custIdDup2,
            name: 'Trần Văn Trùng',
            businessName: 'Cơ sở 2',
            phone: '0922222222',
            debt: 0,
            ownerId: 'owner_1',
          },
        ];
      }
      if (colName === 'products') {
        return [
          {
            id: prodId1,
            name: 'Keo 3X Bond',
            sku: 'KEO3X',
            priceSell: 150000,
            priceImport: 100000,
            stock: 50,
            linkedProductId: prodSourceId,
            excludeProfit: false,
            applyOverheadCost: true,
            ownerId: 'owner_1',
          },
          {
            id: prodNoSkuId,
            name: 'Phụ kiện không SKU',
            priceSell: 50000,
            priceImport: 30000,
            stock: 10,
            ownerId: 'owner_1',
          },
        ];
      }
      if (colName === 'orders') {
        return [
          {
            id: orderId1,
            order_code: 'DH001',
            customerId: custId1,
            customerName: 'A',
            customerBusinessName: 'A', // bug in useOrderForm: copied customerName
            subTotal: 300000,
            totalAmount: 300000,
            paidAmount: 100000,
            debtAmount: 200000,
            status: 'Đơn chốt',
            deliveryStatus: 'Đang giao',
            orderDate: '2026-10-26',
            createdBy: 'uid_creator_1',
            createdByDisplayName: 'Admin',
            items: [
              { productId: prodId1, name: 'Keo 3X Bond', qty: 2, price: 150000, buyPrice: 100000 },
            ],
            ownerId: 'owner_1',
          },
        ];
      }
      if (colName === 'debts') {
        return [
          {
            id: 'debt_doc_unmatched_1',
            customerId: '',
            customerName: 'Khách lạ không ID',
            type: 'debt_increase',
            amount: 200000,
            orderId: `#${orderId1}`,
            createdAt: { seconds: 1792972800 },
            ownerId: 'owner_1',
          },
        ];
      }
      if (colName === 'payments') {
        return [
          {
            id: paymentId1,
            customerId: '',
            customerName: 'A',
            amount: 100000,
            paymentMethod: 'Chuyển khoản',
            date: '2026-10-26',
            proofImage: 'data:image/png;base64,iVBORw0KGgoAAAANS',
            ownerId: 'owner_1',
          },
          {
            id: paymentId2,
            customerId: '',
            customerName: 'Trần Văn Trùng',
            amount: 50000,
            method: 'cash',
            date: '2026-10-26',
            proofImage: 'https://dunvex.com/uploads/proof1.jpg',
            ownerId: 'owner_1',
          },
          {
            id: paymentId3,
            customerId: 'guest_A',
            customerName: 'A',
            amount: 75000,
            method: 'transfer',
            date: '2026-10-26',
            ownerId: 'owner_1',
          },
          {
            id: paymentId4,
            customerId: 'guest_KhachLa',
            customerName: 'Khách Lạ',
            amount: 25000,
            date: '2026-10-26',
            ownerId: 'owner_1',
          },
        ];
      }
      if (colName === 'suppliers') {
        return [
          {
            id: supplierId1,
            name: 'NCC Sắt Thép Miền Nam',
            phone: 988777666,
            address: '123 QL1A',
            category: 'Sắt Thép',
            taxCode: '0301234567',
            bankName: 'VCB',
            bankAccount: '0071000123456',
            bankHolder: 'CONG TY SAT THEP',
            totalDebt: 1500000,
            ownerId: 'owner_1',
          },
        ];
      }
      if (colName === 'supplier_debts') {
        return [
          {
            id: 'sd_doc_1',
            type: 'payment',
            amount: 500000,
            supplierId: supplierId1,
            supplierName: 'NCC Sắt Thép Miền Nam',
            orderId: poId1,
            note: 'Trả tiền nhập hàng',
            createdAt: '2026-10-26',
            ownerId: 'owner_1',
          },
        ];
      }
      if (colName === 'purchase_orders') {
        return [
          {
            id: poId1,
            supplierId: supplierId1,
            supplierName: 'NCC Sắt Thép Miền Nam',
            orderDate: '2026-10-26',
            subTotal: 2000000,
            shippingFee: 100000,
            totalAmount: 2100000,
            paidAmount: 500000,
            debtAmount: 1600000,
            status: 'Hoàn tất',
            items: [
              { productId: prodId1, name: 'Keo 3X Bond', qty: 20, priceImport: 100000 },
            ],
            ownerId: 'owner_1',
          },
        ];
      }
      if (colName === 'inventory_logs') {
        return [
          {
            id: 'inv_log_init_1',
            type: 'init',
            user: 'Nguyễn Kho',
            productId: prodId1,
            productName: 'Keo 3X Bond',
            change: 50,
            previousStock: 0,
            newStock: 50,
            createdAt: '2026-10-26',
            ownerId: 'owner_1',
          },
        ];
      }
      if (colName === 'attendance_logs') {
        return [
          {
            id: 'att_log_1',
            userId: 'uid_nv_1',
            userName: 'Nhân Viên A',
            userEmail: 'nva@test.com',
            date: '2026-10-26',
            checkInTimeStr: '08:02:15 26/10/2026',
            type: 'office',
            status: 'on-time',
            ownerId: 'owner_1',
          },
        ];
      }
      // checkins intentionally empty to verify empty sheet still has headers
      return [];
    });

    const result = await exportLocalDataToExcel({
      ownerId: 'owner_1',
      isEmployee: true,
      role: 'staff', // must still export all admin sheets
    });

    expect(result.totalRows).toBeGreaterThan(0);
    expect(result.fileName).toContain('.xlsx');

    const wb = result.workbook as XLSX.WorkBook;

    // 1. Customers sheet: full ID, phone 9 digits -> leading 0, lat/lng
    const customers = readSheetRows(wb, 'Khách hàng');
    expect(customers).toHaveLength(3);
    expect(customers[0]['ID khách hàng']).toBe(custId1);
    expect(customers[0]['Số điện thoại']).toBe('0901234567');
    expect(customers[0]['Vĩ độ']).toBe(10.7769);
    expect(customers[0]['Kinh độ']).toBe(106.7009);

    // 2. Products sheet: no SKU -> Mã SKU empty, ID sản phẩm full, linkedProductId present
    const products = readSheetRows(wb, 'Sản phẩm');
    expect(products).toHaveLength(2);
    expect(products[0]['ID sản phẩm']).toBe(prodId1);
    expect(products[0]['Mã SKU']).toBe('KEO3X');
    expect(products[0]['ID sản phẩm kho nguồn']).toBe(prodSourceId);
    expect(products[0]['Áp hệ số chi phí']).toBe(true);
    expect(products[1]['ID sản phẩm']).toBe(prodNoSkuId);
    expect(products[1]['Mã SKU']).toBe('');

    // 3. Orders & Chi tiết đơn hàng
    const orders = readSheetRows(wb, 'Đơn hàng');
    expect(orders).toHaveLength(1);
    expect(orders[0]['ID đơn hàng']).toBe(orderId1);
    expect(orders[0]['ID khách hàng']).toBe(custId1);
    expect(orders[0]['Trạng thái khớp khách']).toBe('Đã khớp');
    expect(orders[0]['Tên cơ sở']).toBe('Cửa hàng Nhôm Kính A'); // resolved from customer, not copied 'A'
    expect(orders[0]['Trạng thái đơn']).toBe('Đơn chốt');

    const orderItems = readSheetRows(wb, 'Chi tiết đơn hàng');
    expect(orderItems).toHaveLength(1);
    expect(orderItems[0]['ID đơn hàng']).toBe(orderId1);
    expect(orderItems[0]['ID sản phẩm']).toBe(prodId1);
    expect(orderItems[0]['ID khách hàng']).toBe(custId1);

    // 4. Debts: missing customerId must NOT fallback to debt document id; orderId stripped '#' without slicing
    const debts = readSheetRows(wb, 'Công nợ');
    expect(debts).toHaveLength(1);
    expect(debts[0]['ID dòng']).toBe('debt_doc_unmatched_1');
    expect(debts[0]['ID khách hàng']).toBe('');
    expect(debts[0]['Trạng thái khớp khách']).toBe('Không tìm thấy');
    expect(debts[0]['ID đơn hàng']).toBe(orderId1);

    // 5. Payments: all 4 scenarios + paymentMethod + proofImage sanitization
    const payments = readSheetRows(wb, 'Lịch sử thu tiền');
    expect(payments).toHaveLength(4);
    expect(payments[0]['ID phiếu thu']).toBe(paymentId1);
    expect(payments[0]['ID khách hàng']).toBe(custId1);
    expect(payments[0]['Trạng thái khớp khách']).toBe('Đã khớp');
    expect(payments[0]['Hình thức']).toBe('Chuyển khoản');
    expect(payments[0]['Ảnh chứng từ']).toBe(''); // base64 stripped

    expect(payments[1]['ID phiếu thu']).toBe(paymentId2);
    expect(payments[1]['ID khách hàng']).toBe('');
    expect(payments[1]['Trạng thái khớp khách']).toBe('Trùng tên');
    expect(payments[1]['Hình thức']).toBe('Tiền mặt');
    expect(payments[1]['Ảnh chứng từ']).toBe('https://dunvex.com/uploads/proof1.jpg');

    expect(payments[2]['ID phiếu thu']).toBe(paymentId3);
    expect(payments[2]['ID khách hàng']).toBe(custId1);
    expect(payments[2]['Trạng thái khớp khách']).toBe('Đã khớp');

    expect(payments[3]['ID phiếu thu']).toBe(paymentId4);
    expect(payments[3]['ID khách hàng']).toBe('');
    expect(payments[3]['Trạng thái khớp khách']).toBe('Khách vãng lai');

    // 6. Suppliers & Supplier Debts (ledger, not 0-sum summary)
    const suppliers = readSheetRows(wb, 'Nhà cung cấp');
    expect(suppliers).toHaveLength(1);
    expect(suppliers[0]['ID nhà cung cấp']).toBe(supplierId1);
    expect(suppliers[0]['Số điện thoại']).toBe('0988777666');
    expect(suppliers[0]['Dư nợ hiện tại']).toBe(1500000);

    const supplierDebts = readSheetRows(wb, 'Công nợ NCC');
    expect(supplierDebts).toHaveLength(1);
    expect(supplierDebts[0]['ID nhà cung cấp']).toBe(supplierId1);
    expect(supplierDebts[0]['ID đơn nhập']).toBe(poId1);
    expect(supplierDebts[0]['Số tiền']).toBe(500000);

    // 7. Purchase Orders & Purchase Order Items
    const pos = readSheetRows(wb, 'Đơn nhập');
    expect(pos).toHaveLength(1);
    expect(pos[0]['ID đơn nhập']).toBe(poId1);
    expect(pos[0]['ID nhà cung cấp']).toBe(supplierId1);
    expect(pos[0]['Đã trả']).toBe(500000);

    const poItems = readSheetRows(wb, 'Chi tiết đơn nhập');
    expect(poItems).toHaveLength(1);
    expect(poItems[0]['ID đơn nhập']).toBe(poId1);
    expect(poItems[0]['ID sản phẩm']).toBe(prodId1);

    // 8. Inventory Logs: type init, user field, change qty, full productId
    const invLogs = readSheetRows(wb, 'Tồn kho');
    expect(invLogs).toHaveLength(1);
    expect(invLogs[0]['ID dòng']).toBe('inv_log_init_1');
    expect(invLogs[0]['ID sản phẩm']).toBe(prodId1);
    expect(invLogs[0]['Loại']).toContain('Khởi tạo tồn');
    expect(invLogs[0]['Người thực hiện']).toBe('Nguyễn Kho');
    expect(invLogs[0]['Số lượng']).toBe(50);

    // 9. Attendance Logs: checkInTimeStr -> Giờ vào non-empty
    const attLogs = readSheetRows(wb, 'Chấm công');
    expect(attLogs).toHaveLength(1);
    expect(attLogs[0]['ID dòng']).toBe('att_log_1');
    expect(attLogs[0]['Giờ vào']).toBe('08:02:15 26/10/2026');

    // 10. Empty collection (checkins) still has sheet and header row
    const checkinHeaders = readSheetHeaders(wb, 'Check-in');
    expect(checkinHeaders).toContain('ID dòng');
    expect(checkinHeaders).toContain('ID khách hàng');
    expect(readSheetRows(wb, 'Check-in')).toHaveLength(0);

    // 11. Đối soát sheet has all 13 collections + 2 Khôi phục + 7 Đối soát tiền rows with accurate counts
    const reconciliation = readSheetRows(wb, 'Đối soát');
    expect(reconciliation).toHaveLength(22);
    const byCol = Object.fromEntries(reconciliation.map((r) => [r['Collection'], r]));
    expect(byCol['customers']['Số dòng xuất']).toBe(3);
    expect(byCol['products']['Số dòng xuất']).toBe(2);
    expect(byCol['orders']['Số dòng xuất']).toBe(1);
    expect(byCol['order items']['Số dòng xuất']).toBe(1);
    expect(byCol['debts']['Số dòng xuất']).toBe(1);
    expect(byCol['debts']['Số dòng chưa khớp khóa']).toBe(1);
    expect(byCol['payments']['Số dòng xuất']).toBe(4);
    expect(byCol['payments']['Số dòng chưa khớp khóa']).toBe(2);
    expect(byCol['suppliers']['Số dòng xuất']).toBe(1);
    expect(byCol['supplier_debts']['Số dòng xuất']).toBe(1);
    expect(byCol['purchase_orders']['Số dòng xuất']).toBe(1);
    expect(byCol['purchase order items']['Số dòng xuất']).toBe(1);
    expect(byCol['inventory_logs']['Số dòng xuất']).toBe(1);
    expect(byCol['checkins']['Số dòng xuất']).toBe(0);
    expect(byCol['attendance_logs']['Số dòng xuất']).toBe(1);

    // 12. Sheet Chưa khớp — xử lý tay khớp tổng Số dòng chưa khớp khóa của 6 sheet tương ứng
    const unmatchedRows = readSheetRows(wb, 'Chưa khớp — xử lý tay');
    expect(unmatchedRows).toHaveLength(3); // 1 debt + 2 payments
    expect(unmatchedRows.every((r) => r['Lý do'] !== 'Đã khớp')).toBe(true);
  });

  it('should use identical full-ID columns in view export formatters and format 9-digit numeric phones', () => {
    expect(formatPhoneForExcel(901234567)).toBe('0901234567');
    expect(formatPhoneForExcel('0901234567')).toBe('0901234567');

    const custRows = formatCustomerRowsForExcel([
      { id: 'cust_ViewFullId_123456', name: 'Khách A', phone: 901234567, lat: 10.5, lng: 106.5 },
    ]);
    expect(custRows[0]['ID khách hàng']).toBe('cust_ViewFullId_123456');
    expect(custRows[0]['Số điện thoại']).toBe('0901234567');
    expect(custRows[0]['Vĩ độ']).toBe(10.5);
    expect(custRows[0]['Kinh độ']).toBe(106.5);

    const prodRows = formatProductRowsForExcel([
      { id: 'prod_ViewFullId_123456', name: 'SP A', linkedProductId: 'prod_Src_999', excludeProfit: true, createdAt: '2026-04-15T08:00:00.000Z' },
      { id: 'prod_NoDate_654321', name: 'SP B' },
    ]);
    expect(prodRows[0]['ID sản phẩm']).toBe('prod_ViewFullId_123456');
    expect(prodRows[0]['Mã SKU']).toBe('');
    expect(prodRows[0]['ID sản phẩm kho nguồn']).toBe('prod_Src_999');
    expect(prodRows[0]['Không tính lợi nhuận']).toBe(true);
    expect(prodRows[0]['Ngày tạo']).toBe('26/10/2026');
    expect(prodRows[0]['Ngày tạo ISO']).toBe('2026-04-15');
    expect(prodRows[1]['Ngày tạo']).toBe('');
    expect(prodRows[1]['Ngày tạo ISO']).toBe('');

    const debtSummaryRows = formatCustomerDebtSummaryRowsForExcel([
      { id: 'cust_DebtSummary_FullId', name: 'Khách B', phone: 912345678, currentDebt: 500000 },
    ]);
    expect(debtSummaryRows[0]['ID khách hàng']).toBe('cust_DebtSummary_FullId');
    expect(debtSummaryRows[0]['Số điện thoại']).toBe('0912345678');
  });

  it('should throw an informative error when all collections fail to fetch on Web', async () => {
    vi.mocked(isNativeApp).mockReturnValue(false);
    vi.mocked(getCollection).mockRejectedValue(new Error('Unauthorized 401'));

    await expect(exportLocalDataToExcel({ ownerId: 'owner_1' }))
      .rejects
      .toThrow('Không thể tải dữ liệu từ máy chủ để xuất Excel');
  });

  it('should preserve full ID khách hàng on Đơn hàng sheet when reading back serialized xlsx with date range filter', async () => {
    const oldCustId = 'cust_OldCustomer_20250110_FullId';
    const uniquePhoneCustId = 'cust_UniquePhone_9988776655';
    const dupCust1Id = 'cust_DupOrder_111111111';
    const dupCust2Id = 'cust_DupOrder_222222222';

    vi.mocked(isNativeApp).mockReturnValue(false);
    vi.mocked(getCollection).mockImplementation(async (colName: string) => {
      if (colName === 'customers') {
        return [
          {
            id: oldCustId,
            name: 'Khách Lâu Năm',
            businessName: 'Cửa hàng Lâu Năm',
            phone: '0909111222',
            createdAt: '2025-01-10T08:00:00.000Z', // trước startDate
            ownerId: 'owner_1',
          },
          {
            id: uniquePhoneCustId,
            name: 'Khách Đối Chiếu SĐT',
            phone: '0988123456',
            createdAt: '2025-03-01T08:00:00.000Z', // trước startDate
            ownerId: 'owner_1',
          },
          {
            id: dupCust1Id,
            name: 'Nguyễn Văn Trùng',
            phone: '0911000111',
            createdAt: '2025-02-01T08:00:00.000Z',
            ownerId: 'owner_1',
          },
          {
            id: dupCust2Id,
            name: 'Nguyễn Văn Trùng',
            phone: '0911000222',
            createdAt: '2025-02-02T08:00:00.000Z',
            ownerId: 'owner_1',
          },
        ];
      }
      if (colName === 'orders') {
        return [
          {
            id: 'ord_valid_old_cust_01',
            order_code: 'DH101',
            customerId: oldCustId,
            customerName: 'Khách Lâu Năm',
            orderDate: '2026-11-15',
            totalAmount: 500000,
            items: [],
            ownerId: 'owner_1',
          },
          {
            id: 'ord_guest_unique_phone_02',
            order_code: 'DH102',
            customerId: 'guest_KhachMoi',
            customerName: 'Tên Khác',
            customerPhone: '0988123456',
            orderDate: '2026-11-16',
            totalAmount: 200000,
            items: [],
            ownerId: 'owner_1',
          },
          {
            id: 'ord_dup_name_03',
            order_code: 'DH103',
            customerId: '',
            customerName: 'Nguyễn Văn Trùng',
            orderDate: '2026-11-17',
            totalAmount: 150000,
            items: [],
            ownerId: 'owner_1',
          },
          {
            id: 'ord_guest_walkin_04',
            order_code: 'DH104',
            customerId: 'guest_KhachVangLai',
            customerName: 'Khách vãng lai',
            orderDate: '2026-11-18',
            totalAmount: 100000,
            items: [],
            ownerId: 'owner_1',
          },
          {
            id: 'ord_unknown_05',
            order_code: 'DH105',
            customerId: '',
            customerName: 'Khách Không Tồn Tại',
            orderDate: '2026-11-19',
            totalAmount: 50000,
            items: [],
            ownerId: 'owner_1',
          },
        ];
      }
      return [];
    });

    const result = await exportLocalDataToExcel({
      ownerId: 'owner_1',
      startDate: '2026-11-01',
      endDate: '2026-11-30',
    });

    // Ghi ra buffer .xlsx thực tế rồi đọc ngược lại để xác nhận file xuất
    const xlsxBuffer = XLSX.write(result.workbook, { bookType: 'xlsx', type: 'buffer' });
    const parsedWb = XLSX.read(xlsxBuffer, { type: 'buffer' });

    const headers = readSheetHeaders(parsedWb, 'Đơn hàng');
    expect(headers).toContain('ID khách hàng');
    expect(headers).toContain('Trạng thái khớp khách');

    const orders = readSheetRows(parsedWb, 'Đơn hàng');
    expect(orders).toHaveLength(5);

    expect(orders[0]['Mã đơn']).toBe('DH101');
    expect(orders[0]['ID khách hàng']).toBe(oldCustId);
    expect(orders[0]['Trạng thái khớp khách']).toBe('Đã khớp');

    expect(orders[1]['Mã đơn']).toBe('DH102');
    expect(orders[1]['ID khách hàng']).toBe(uniquePhoneCustId);
    expect(orders[1]['Trạng thái khớp khách']).toBe('Đã khớp');

    expect(orders[2]['Mã đơn']).toBe('DH103');
    expect(orders[2]['ID khách hàng']).toBe('');
    expect(orders[2]['Trạng thái khớp khách']).toBe('Trùng tên');

    expect(orders[3]['Mã đơn']).toBe('DH104');
    expect(orders[3]['ID khách hàng']).toBe('');
    expect(orders[3]['Trạng thái khớp khách']).toBe('Khách vãng lai');

    expect(orders[4]['Mã đơn']).toBe('DH105');
    expect(orders[4]['ID khách hàng']).toBe('');
    expect(orders[4]['Trạng thái khớp khách']).toBe('Không tìm thấy');

    // Khách hàng chỉ lọc theo ngày tạo: các khách tạo trước startDate đều bị loại khỏi sheet Khách hàng dù có đơn hàng trong khoảng
    const customerIdsInSheet = new Set(readSheetRows(parsedWb, 'Khách hàng').map((r) => r['ID khách hàng']));
    expect(customerIdsInSheet.has(oldCustId)).toBe(false);
    expect(customerIdsInSheet.has(uniquePhoneCustId)).toBe(false);
    expect(customerIdsInSheet.has(dupCust1Id)).toBe(false);
    expect(customerIdsInSheet.has(dupCust2Id)).toBe(false);
  });

  it('should still include ID khách hàng header in Đơn hàng sheet when there are zero orders', async () => {
    vi.mocked(isNativeApp).mockReturnValue(false);
    vi.mocked(getCollection).mockResolvedValue([]);

    const result = await exportLocalDataToExcel({
      ownerId: 'owner_1',
      startDate: '2026-11-01',
      endDate: '2026-11-30',
    });

    const xlsxBuffer = XLSX.write(result.workbook, { bookType: 'xlsx', type: 'buffer' });
    const parsedWb = XLSX.read(xlsxBuffer, { type: 'buffer' });

    const headers = readSheetHeaders(parsedWb, 'Đơn hàng');
    expect(headers).toContain('ID khách hàng');
    expect(readSheetRows(parsedWb, 'Đơn hàng')).toHaveLength(0);
  });

  it('should exclude customers and products created before startDate from master sheets even when referenced by in-range orders, while still matching order IDs', async () => {
    const oldCustId = 'cust_BeforeRange_FullId_001';
    const oldProdId = 'prod_BeforeRange_FullId_002';

    vi.mocked(isNativeApp).mockReturnValue(false);
    vi.mocked(getCollection).mockImplementation(async (colName: string) => {
      if (colName === 'customers') {
        return [
          {
            id: oldCustId,
            name: 'Khách Cũ Ngoài Khoảng Ngày',
            phone: '0905123456',
            createdAt: '2024-06-01T00:00:00.000Z',
            ownerId: 'owner_1',
          },
        ];
      }
      if (colName === 'products') {
        return [
          {
            id: oldProdId,
            name: 'Sản Phẩm Cũ Ngoài Khoảng Ngày',
            sku: 'SP_CU_01',
            priceSell: 120000,
            priceImport: 80000,
            createdAt: '2024-06-01T00:00:00.000Z',
            ownerId: 'owner_1',
          },
        ];
      }
      if (colName === 'orders') {
        return [
          {
            id: 'ord_in_range_1',
            order_code: 'DH_IN_01',
            customerId: oldCustId,
            customerName: 'Khách Cũ Ngoài Khoảng Ngày',
            orderDate: '2026-11-15',
            totalAmount: 240000,
            items: [
              { productId: oldProdId, name: 'Sản Phẩm Cũ Ngoài Khoảng Ngày', qty: 2, price: 120000 },
            ],
            ownerId: 'owner_1',
          },
          {
            id: 'ord_out_of_range_2',
            order_code: 'DH_OUT_02',
            customerId: oldCustId,
            customerName: 'Khách Cũ Ngoài Khoảng Ngày',
            orderDate: '2026-10-01', // ngoài startDate
            totalAmount: 120000,
            items: [
              { productId: oldProdId, name: 'Sản Phẩm Cũ Ngoài Khoảng Ngày', qty: 1, price: 120000 },
            ],
            ownerId: 'owner_1',
          },
        ];
      }
      return [];
    });

    const result = await exportLocalDataToExcel({
      ownerId: 'owner_1',
      startDate: '2026-11-01',
      endDate: '2026-11-30',
    });

    const xlsxBuffer = XLSX.write(result.workbook, { bookType: 'xlsx', type: 'buffer' });
    const parsedWb = XLSX.read(xlsxBuffer, { type: 'buffer' });

    const customerRows = readSheetRows(parsedWb, 'Khách hàng');
    const productRows = readSheetRows(parsedWb, 'Sản phẩm');
    const orderRows = readSheetRows(parsedWb, 'Đơn hàng');
    const orderDetailRows = readSheetRows(parsedWb, 'Chi tiết đơn hàng');

    // Giao dịch vẫn lọc theo khoảng ngày
    expect(orderRows).toHaveLength(1);
    expect(orderRows[0]['Mã đơn']).toBe('DH_IN_01');
    expect(orderRows[0]['ID khách hàng']).toBe(oldCustId);

    // Khách hàng & sản phẩm chỉ lọc theo ngày tạo nên bản ghi tạo trước startDate bị loại khỏi sheet danh mục,
    // nhưng đơn hàng & chi tiết đơn hàng trong khoảng vẫn khớp đúng ID qua matcher từ rawData
    const customerIdsInSheet = new Set(customerRows.map((r) => r['ID khách hàng']).filter(Boolean));
    const productIdsInSheet = new Set(productRows.map((r) => r['ID sản phẩm']).filter(Boolean));

    expect(customerIdsInSheet.has(oldCustId)).toBe(false);
    expect(productIdsInSheet.has(oldProdId)).toBe(false);

    for (const row of orderRows) {
      if (row['ID khách hàng']) {
        expect(customerIdsInSheet.has(row['ID khách hàng'])).toBe(false);
      }
    }
    expect(orderDetailRows).toHaveLength(1);
    expect(orderDetailRows[0]['ID sản phẩm']).toBe(oldProdId);
    expect(productIdsInSheet.has(orderDetailRows[0]['ID sản phẩm'])).toBe(false);
  });

  it('should filter customers and products by createdAt only while keeping supplier activity filter, and reconcile counts in serialized .xlsx', async () => {
    const custAugNoTx = 'cust_Aug2026_NoTx_FullId_01';
    const custDecWithMarOrder = 'cust_Dec2025_MarOrder_FullId_02';
    const custFebNoTx = 'cust_Feb2026_NoTx_FullId_03';
    const custNoCreatedAt = 'cust_NoCreatedAt_FullId_04';

    const prodSepUnsold = 'prod_Sep2026_Unsold_FullId_01';
    const prod2025SoldApr = 'prod_2025_SoldApr_FullId_02';
    const prodNoCreatedAt = 'prod_NoCreatedAt_FullId_03';

    const supOldWithPo = 'sup_Old2025_WithPo_FullId_01';
    const supAugNoTx = 'sup_Aug2026_NoTx_FullId_02';

    vi.mocked(isNativeApp).mockReturnValue(false);
    vi.mocked(getCollection).mockImplementation(async (colName: string) => {
      if (colName === 'customers') {
        return [
          {
            id: custAugNoTx,
            name: 'Khách Tháng 8 Ngoài Khoảng',
            phone: '0901000001',
            createdAt: '2026-08-15T08:00:00.000Z',
            ownerId: 'owner_1',
          },
          {
            id: custDecWithMarOrder,
            name: 'Khách Tháng 12 Mua Tháng 3',
            phone: '0901000002',
            createdAt: '2025-12-10T08:00:00.000Z',
            ownerId: 'owner_1',
          },
          {
            id: custFebNoTx,
            name: 'Khách Tháng 2 Không Đơn',
            phone: '0901000003',
            createdAt: '2026-02-14T08:00:00.000Z',
            ownerId: 'owner_1',
          },
          {
            id: custNoCreatedAt,
            name: 'Khách Thiếu Ngày Tạo',
            phone: '0901000004',
            ownerId: 'owner_1',
          },
        ];
      }
      if (colName === 'products') {
        return [
          {
            id: prodSepUnsold,
            name: 'Sản phẩm Tháng 9 Chưa Bán',
            sku: 'SP_SEP_09',
            priceSell: 100000,
            createdAt: '2026-09-01T08:00:00.000Z',
            ownerId: 'owner_1',
          },
          {
            id: prod2025SoldApr,
            name: 'Sản phẩm 2025 Bán Tháng 4',
            sku: 'SP_2025_04',
            priceSell: 200000,
            createdAt: '2025-05-10T08:00:00.000Z',
            ownerId: 'owner_1',
          },
          {
            id: prodNoCreatedAt,
            name: 'Sản phẩm Không Ngày Tạo',
            sku: 'SP_NODATE',
            priceSell: 50000,
            ownerId: 'owner_1',
          },
        ];
      }
      if (colName === 'suppliers') {
        return [
          {
            id: supOldWithPo,
            name: 'NCC Cũ Có Đơn Nhập Tháng 4',
            phone: '0908000001',
            totalDebt: 300000,
            createdAt: '2025-04-01T08:00:00.000Z',
            ownerId: 'owner_1',
          },
          {
            id: supAugNoTx,
            name: 'NCC Tháng 8 Không Phát Sinh',
            phone: '0908000002',
            totalDebt: 999000,
            createdAt: '2026-08-05T08:00:00.000Z',
            ownerId: 'owner_1',
          },
        ];
      }
      if (colName === 'orders') {
        return [
          {
            id: 'ord_mar_2026_01',
            order_code: 'DH_0326',
            customerId: custDecWithMarOrder,
            customerName: 'Khách Tháng 12 Mua Tháng 3',
            orderDate: '2026-03-20',
            totalAmount: 200000,
            items: [
              { productId: prod2025SoldApr, name: 'Sản phẩm 2025 Bán Tháng 4', qty: 1, price: 200000 },
            ],
            ownerId: 'owner_1',
          },
          {
            id: 'ord_aug_2026_out',
            order_code: 'DH_0826_OUT',
            customerId: custAugNoTx,
            customerName: 'Khách Tháng 8 Ngoài Khoảng',
            orderDate: '2026-08-20',
            totalAmount: 100000,
            items: [
              { productId: prodSepUnsold, name: 'Sản phẩm Tháng 9 Chưa Bán', qty: 1, price: 100000 },
            ],
            ownerId: 'owner_1',
          },
        ];
      }
      if (colName === 'debts') {
        return [
          {
            id: 'debt_no_date_01',
            customerId: custDecWithMarOrder,
            customerName: 'Khách Tháng 12 Mua Tháng 3',
            type: 'debt_increase',
            amount: 200000,
            ownerId: 'owner_1',
          },
        ];
      }
      if (colName === 'purchase_orders') {
        return [
          {
            id: 'po_apr_2026_01',
            supplierId: supOldWithPo,
            supplierName: 'NCC Cũ Có Đơn Nhập Tháng 4',
            orderDate: '2026-04-10',
            totalAmount: 300000,
            items: [],
            ownerId: 'owner_1',
          },
        ];
      }
      return [];
    });

    const result = await exportLocalDataToExcel({
      ownerId: 'owner_1',
      startDate: '2026-01-01',
      endDate: '2026-05-31',
    });

    const xlsxBuffer = XLSX.write(result.workbook, { bookType: 'xlsx', type: 'buffer' });
    const parsedWb = XLSX.read(xlsxBuffer, { type: 'buffer' });

    // Khách hàng: chỉ lọc theo createdAt (thiếu createdAt vẫn giữ)
    const customerRows = readSheetRows(parsedWb, 'Khách hàng');
    const customerIds = new Set(customerRows.map((r) => r['ID khách hàng']));
    expect(customerIds.has(custAugNoTx)).toBe(false);        // tạo 08/2026 -> loại
    expect(customerIds.has(custDecWithMarOrder)).toBe(false); // tạo 12/2025, dù có đơn 03/2026 -> loại
    expect(customerIds.has(custFebNoTx)).toBe(true);         // tạo 02/2026 -> giữ
    expect(customerIds.has(custNoCreatedAt)).toBe(true);     // thiếu createdAt -> giữ
    expect(customerRows).toHaveLength(2);

    const orderRows = readSheetRows(parsedWb, 'Đơn hàng');
    expect(orderRows).toHaveLength(1);
    expect(orderRows[0]['ID khách hàng']).toBe(custDecWithMarOrder);
    expect(orderRows[0]['Trạng thái khớp khách']).toBe('Đã khớp');

    // Sản phẩm: chỉ lọc theo createdAt (thiếu createdAt vẫn giữ) + có cột Ngày tạo / Ngày tạo ISO
    const productHeaders = readSheetHeaders(parsedWb, 'Sản phẩm');
    expect(productHeaders).toContain('Ngày tạo');
    expect(productHeaders).toContain('Ngày tạo ISO');

    const productRows = readSheetRows(parsedWb, 'Sản phẩm');
    const productById = Object.fromEntries(productRows.map((r) => [r['ID sản phẩm'], r]));
    expect(productById[prodSepUnsold]).toBeUndefined();      // tạo 09/2026 -> loại
    expect(productById[prod2025SoldApr]).toBeUndefined();    // tạo 2025, dù bán trong đơn 03/2026 -> loại
    expect(productById[prodNoCreatedAt]).toBeDefined();      // thiếu createdAt -> giữ
    expect(productRows).toHaveLength(1);

    // 4.6 & R5: Nhà cung cấp & Dư nợ NCC
    const supplierRows = readSheetRows(parsedWb, 'Nhà cung cấp');
    expect(supplierRows).toHaveLength(1);
    expect(supplierRows[0]['ID nhà cung cấp']).toBe(supOldWithPo);

    const supDebtSummaryRows = readSheetRows(parsedWb, 'Dư nợ NCC');
    expect(supDebtSummaryRows).toHaveLength(1);
    expect(supDebtSummaryRows[0]['ID nhà cung cấp']).toBe(supOldWithPo);

    // 4.7: Giao dịch không có ngày vẫn được giữ
    const debtRows = readSheetRows(parsedWb, 'Công nợ');
    expect(debtRows).toHaveLength(1);
    expect(debtRows[0]['ID dòng']).toBe('debt_no_date_01');

    // 4.8: Đối soát khớp số document gốc và số dòng xuất sau lọc
    const reconciliation = readSheetRows(parsedWb, 'Đối soát');
    const byCol = Object.fromEntries(reconciliation.map((r) => [r['Collection'], r]));
    expect(byCol['customers']['Số document']).toBe(4);
    expect(byCol['customers']['Số dòng xuất']).toBe(2);
    expect(byCol['products']['Số document']).toBe(3);
    expect(byCol['products']['Số dòng xuất']).toBe(1);
    expect(byCol['suppliers']['Số document']).toBe(2);
    expect(byCol['suppliers']['Số dòng xuất']).toBe(1);
    expect(byCol['orders']['Số document']).toBe(2);
    expect(byCol['orders']['Số dòng xuất']).toBe(1);
    expect(byCol['debts']['Số document']).toBe(1);
    expect(byCol['debts']['Số dòng xuất']).toBe(1);

    // 4.9: Sheet trống vẫn có header & không lộ ownerId
    const checkinHeaders = readSheetHeaders(parsedWb, 'Check-in');
    expect(checkinHeaders).toContain('ID dòng');
    expect(customerHeadersCheck(parsedWb, 'Khách hàng')).toBe(false);
    expect(customerHeadersCheck(parsedWb, 'Sản phẩm')).toBe(false);
  });

  it('should print canonical names + snapshot column, populate Chưa khớp — xử lý tay, fix payment status, add Tăng nợ theo sổ & Đối soát tiền in serialized .xlsx', async () => {
    const custId = 'cust_Canonical_FullId_01';
    const prodId = 'prod_Canonical_FullId_01';

    vi.mocked(isNativeApp).mockReturnValue(false);
    vi.mocked(getCollection).mockImplementation(async (colName: string) => {
      if (colName === 'customers') {
        return [
          {
            id: custId,
            name: 'Công Ty Chuẩn Mới',
            phone: '0901234567',
            debt: 120000,
            ownerId: 'owner_1',
          },
        ];
      }
      if (colName === 'products') {
        return [
          {
            id: prodId,
            name: 'Tấm Duraflex 6mm Chuẩn',
            sku: 'DURA6',
            priceSell: 200000,
            ownerId: 'owner_1',
          },
        ];
      }
      if (colName === 'orders') {
        return [
          {
            id: 'ord_paid_full_01',
            order_code: 'DH_PAID',
            customerId: custId,
            customerName: 'Tên Snapshot Cũ', // khác tên hiện tại
            orderDate: '2026-03-10',
            totalAmount: 200000,
            paidAmount: 200000,
            debtAmount: 0,
            // isPaid cố ý không set để kiểm tra fix §2.3(a)
            items: [
              { productId: prodId, name: 'Tên SP Snapshot Cũ', qty: 1, price: 200000 },
              { productId: '', name: 'Món Gõ Tay Chưa Khớp', qty: 2, price: 50000 },
            ],
            ownerId: 'owner_1',
          },
          {
            id: 'ord_unmatched_02',
            order_code: 'DH_UNMATCHED',
            customerId: '',
            customerName: 'Khách Lạ Không Có ID',
            customerPhone: '0999888777',
            orderDate: '2026-03-15',
            totalAmount: 300000,
            paidAmount: 100000,
            debtAmount: 200000,
            items: [],
            ownerId: 'owner_1',
          },
        ];
      }
      if (colName === 'debts') {
        return [
          {
            id: 'debt_inc_1',
            customerId: custId,
            customerName: 'Tên Nợ Snapshot Cũ',
            orderId: '#ord_unmatched_02',
            type: 'debt_increase',
            amount: 150000,
            createdAt: '2026-03-15',
            ownerId: 'owner_1',
          },
          {
            id: 'debt_inc_2',
            customerId: custId,
            customerName: 'Tên Nợ Snapshot Cũ',
            orderId: 'ord_unmatched_02',
            type: 'debt_increase',
            amount: 50000,
            createdAt: '2026-03-16',
            ownerId: 'owner_1',
          },
          {
            id: 'debt_pay_1',
            customerId: custId,
            customerName: 'Công Ty Chuẩn Mới',
            type: 'payment',
            amount: 80000,
            createdAt: '2026-03-17',
            ownerId: 'owner_1',
          },
          {
            id: 'debt_adj_1',
            customerId: custId,
            customerName: 'Công Ty Chuẩn Mới',
            type: 'cancellation',
            amount: 10000,
            createdAt: '2026-03-18',
            ownerId: 'owner_1',
          },
        ];
      }
      if (colName === 'payments') {
        return [
          {
            id: 'pay_1',
            customerId: custId,
            customerName: 'Tên Thu Snapshot Cũ',
            amount: 80000,
            date: '2026-03-17',
            ownerId: 'owner_1',
          },
        ];
      }
      if (colName === 'inventory_logs') {
        return [
          {
            id: 'inv_1',
            productId: prodId,
            productName: 'Tên Kho Snapshot Cũ',
            type: 'export',
            qty: -1,
            createdAt: '2026-03-10',
            ownerId: 'owner_1',
          },
        ];
      }
      return [];
    });

    const result = await exportLocalDataToExcel({ ownerId: 'owner_1' });
    const xlsxBuffer = XLSX.write(result.workbook, { bookType: 'xlsx', type: 'buffer' });
    const parsedWb = XLSX.read(xlsxBuffer, { type: 'buffer' });

    // (i) Tên chuẩn + Tên gốc trong dòng trên các sheet
    const orders = readSheetRows(parsedWb, 'Đơn hàng');
    expect(orders[0]['Tên khách hàng']).toBe('Công Ty Chuẩn Mới');
    expect(orders[0]['Tên gốc trong dòng']).toBe('Tên Snapshot Cũ');
    expect(orders[1]['Tên khách hàng']).toBe('Khách Lạ Không Có ID');
    expect(orders[1]['Tên gốc trong dòng']).toBe('Khách Lạ Không Có ID');

    const orderItems = readSheetRows(parsedWb, 'Chi tiết đơn hàng');
    expect(orderItems[0]['Khách hàng']).toBe('Công Ty Chuẩn Mới');
    expect(orderItems[0]['Tên sản phẩm']).toBe('Tấm Duraflex 6mm Chuẩn');
    expect(orderItems[0]['Tên gốc trong dòng']).toBe('Tên SP Snapshot Cũ');
    expect(orderItems[1]['Tên sản phẩm']).toBe('Món Gõ Tay Chưa Khớp');
    expect(orderItems[1]['Tên gốc trong dòng']).toBe('Món Gõ Tay Chưa Khớp');

    const debts = readSheetRows(parsedWb, 'Công nợ');
    expect(debts[0]['Tên khách hàng']).toBe('Công Ty Chuẩn Mới');
    expect(debts[0]['Tên gốc trong dòng']).toBe('Tên Nợ Snapshot Cũ');

    const payments = readSheetRows(parsedWb, 'Lịch sử thu tiền');
    expect(payments[0]['Tên khách hàng']).toBe('Công Ty Chuẩn Mới');
    expect(payments[0]['Tên gốc trong dòng']).toBe('Tên Thu Snapshot Cũ');

    const invLogs = readSheetRows(parsedWb, 'Tồn kho');
    expect(invLogs[0]['Tên sản phẩm']).toBe('Tấm Duraflex 6mm Chuẩn');
    expect(invLogs[0]['Tên gốc trong dòng']).toBe('Tên Kho Snapshot Cũ');

    // (ii) Sheet Chưa khớp — xử lý tay chỉ chứa dòng chưa khớp và khớp tổng Số dòng chưa khớp khóa
    const unmatched = readSheetRows(parsedWb, 'Chưa khớp — xử lý tay');
    expect(unmatched).toHaveLength(2); // 1 chi tiết đơn hàng + 1 đơn hàng
    expect(unmatched.map((r) => r['Sheet gốc'])).toEqual(['Chi tiết đơn hàng', 'Đơn hàng']);
    expect(unmatched[0]['Tên']).toBe('Món Gõ Tay Chưa Khớp');
    expect(unmatched[0]['Lý do']).toBe('Không tìm thấy');
    expect(unmatched[1]['ID đơn hàng']).toBe('ord_unmatched_02');
    expect(unmatched[1]['Lý do']).toBe('Không tìm thấy');

    // (iii) Trạng thái thanh toán khi paidAmount == totalAmount dù isPaid không set
    expect(orders[0]['Trạng thái thanh toán']).toBe('Đã thanh toán');
    expect(orders[1]['Trạng thái thanh toán']).toBe('Thanh toán 1 phần');

    // (iv) Cột Tăng nợ theo sổ (đ)
    expect(orders[0]['Tăng nợ theo sổ (đ)']).toBe(0);
    expect(orders[1]['Tăng nợ theo sổ (đ)']).toBe(200000); // 150000 + 50000

    // (v) Khối Đối soát tiền ở cuối sheet Đối soát (cột Số tiền (đ))
    expect(readSheetHeaders(parsedWb, 'Đối soát')).toEqual([
      'Collection',
      'Số document',
      'Số dòng xuất',
      'Số dòng chưa khớp khóa',
      'Lỗi đọc',
      'Số tiền (đ)',
    ]);
    const reconciliation = readSheetRows(parsedWb, 'Đối soát');
    const byCol = Object.fromEntries(reconciliation.map((r) => [r['Collection'], r]));
    expect(byCol['Đối soát tiền — Tổng Còn nợ đơn hàng']['Số tiền (đ)']).toBe(200000);
    expect(byCol['Đối soát tiền — Tổng debt_increase (sổ nợ)']['Số tiền (đ)']).toBe(200000);
    expect(byCol['Đối soát tiền — Tổng payment (sổ nợ)']['Số tiền (đ)']).toBe(80000);
    expect(byCol['Đối soát tiền — Tổng adjustment (sổ nợ)']['Số tiền (đ)']).toBe(10000);
    expect(byCol['Đối soát tiền — Nợ ròng sổ nợ (tăng - trả + điều chỉnh)']['Số tiền (đ)']).toBe(130000);
    expect(byCol['Đối soát tiền — Tổng phiếu thu (Lịch sử thu tiền)']['Số tiền (đ)']).toBe(80000);
    expect(byCol['Đối soát tiền — Tổng Số dư công nợ hiện tại (Khách hàng)']['Số tiền (đ)']).toBe(120000);
    expect(byCol['Đối soát tiền — Tổng Còn nợ đơn hàng']['Số dòng xuất']).toBe('');
  });

  it('should recover deleted customers and products with original IDs without fallback matching (§2.5) in serialized .xlsx', async () => {
    const deletedCustId = 'cust_Deleted_FullId_999';
    const existingCustId = 'cust_Existing_SamePhone_111';
    const deletedProdId = 'prod_Deleted_FullId_888';
    const existingProdId = 'prod_Existing_SameSku_222';

    vi.mocked(isNativeApp).mockReturnValue(false);
    vi.mocked(getCollection).mockImplementation(async (colName: string) => {
      if (colName === 'customers') {
        return [
          {
            id: existingCustId,
            name: 'Tên Xoá Chuẩn',
            phone: '0909888777', // cố ý trùng SĐT và tên để kiểm tra matcher KHÔNG nối nhầm
            createdAt: '2026-01-01T00:00:00.000Z',
            ownerId: 'owner_1',
          },
        ];
      }
      if (colName === 'products') {
        return [
          {
            id: existingProdId,
            name: 'SP Đã Xoá',
            sku: 'DEL888', // cố ý trùng SKU để kiểm tra matcher KHÔNG nối nhầm
            createdAt: '2026-01-01T00:00:00.000Z',
            ownerId: 'owner_1',
          },
        ];
      }
      if (colName === 'orders') {
        return [
          {
            id: 'ord_del_1',
            order_code: 'DH_DEL_01',
            customerId: deletedCustId,
            customerName: 'Tên Xoá Lần 1',
            customerPhone: '0909888777',
            orderDate: '2026-03-10',
            totalAmount: 110000,
            paidAmount: 0,
            items: [
              {
                productId: deletedProdId,
                name: 'SP Đã Xoá',
                sku: 'DEL888',
                unit: 'Cái',
                specification: '6mm',
                qty: 2,
                price: 55000,
                buyPrice: 40000,
              },
            ],
            ownerId: 'owner_1',
          },
          {
            id: 'ord_del_2',
            order_code: 'DH_DEL_02',
            customerId: deletedCustId,
            customerName: 'Tên Xoá Chuẩn',
            customerPhone: '0909888777',
            orderDate: '2026-04-05',
            totalAmount: 55000,
            paidAmount: 55000,
            items: [],
            ownerId: 'owner_1',
          },
        ];
      }
      if (colName === 'payments') {
        return [
          {
            id: 'pay_del_1',
            customerId: deletedCustId,
            customerName: 'Tên Xoá Chuẩn',
            customerPhone: '0909888777',
            amount: 55000,
            date: '2026-04-06',
            ownerId: 'owner_1',
          },
        ];
      }
      return [];
    });

    // Dùng khoảng ngày hẹp (tháng 5) để xác minh dòng khôi phục LUÔN xuất (không bị lọc ngày)
    const result = await exportLocalDataToExcel({
      ownerId: 'owner_1',
      startDate: '2026-05-01',
      endDate: '2026-05-31',
    });
    const xlsxBuffer = XLSX.write(result.workbook, { bookType: 'xlsx', type: 'buffer' });
    const parsedWb = XLSX.read(xlsxBuffer, { type: 'buffer' });

    // Khách hàng khôi phục vẫn xuất dù ngoài khoảng ngày
    const customers = readSheetRows(parsedWb, 'Khách hàng');
    expect(customers).toHaveLength(1);
    expect(customers[0]['ID khách hàng']).toBe(deletedCustId);
    expect(customers[0]['Tên khách hàng']).toBe('Tên Xoá Chuẩn'); // mode (2 lần vs 1 lần)
    expect(customers[0]['Số điện thoại']).toBe('0909888777');
    expect(customers[0]['Trạng thái']).toBe('Khôi phục từ giao dịch (bản ghi gốc đã xoá)');
    expect(customers[0]['Ngày tạo ISO']).toBe('2026-03-10'); // ngày giao dịch sớm nhất

    // Sản phẩm khôi phục vẫn xuất dù ngoài khoảng ngày
    const products = readSheetRows(parsedWb, 'Sản phẩm');
    expect(products).toHaveLength(1);
    expect(products[0]['ID sản phẩm']).toBe(deletedProdId);
    expect(products[0]['Tên sản phẩm']).toBe('SP Đã Xoá');
    expect(products[0]['Mã SKU']).toBe('DEL888');
    expect(products[0]['Đơn vị tính']).toBe('Cái');
    expect(products[0]['Quy cách']).toBe('6mm');
    expect(products[0]['Giá bán (đ)']).toBe(55000);
    expect(products[0]['Giá vốn (đ)']).toBe(40000);
    expect(products[0]['Trạng thái']).toBe('Khôi phục từ giao dịch (bản ghi gốc đã xoá)');
    expect(products[0]['Ngày tạo ISO']).toBe('2026-03-10');

    // Kiểm tra trên lần xuất không lọc ngày: đơn & chi tiết đơn KHÔNG fallback sang existingCustId / existingProdId
    const fullResult = await exportLocalDataToExcel({ ownerId: 'owner_1' });
    const fullWb = XLSX.read(XLSX.write(fullResult.workbook, { bookType: 'xlsx', type: 'buffer' }), { type: 'buffer' });

    const fullOrders = readSheetRows(fullWb, 'Đơn hàng');
    expect(fullOrders[0]['ID khách hàng']).toBe('');
    expect(fullOrders[0]['ID khách hàng gốc']).toBe(deletedCustId);
    expect(fullOrders[0]['Trạng thái khớp khách']).toBe('Không tìm thấy (bản ghi gốc đã xoá)');

    const fullOrderItems = readSheetRows(fullWb, 'Chi tiết đơn hàng');
    expect(fullOrderItems[0]['ID sản phẩm']).toBe('');
    expect(fullOrderItems[0]['ID sản phẩm gốc']).toBe(deletedProdId);
    expect(fullOrderItems[0]['Trạng thái khớp sản phẩm']).toBe('Không tìm thấy (bản ghi gốc đã xoá)');

    // Đối soát đếm riêng số dòng khôi phục
    const reconciliation = readSheetRows(fullWb, 'Đối soát');
    const byCol = Object.fromEntries(reconciliation.map((r) => [r['Collection'], r]));
    expect(byCol['Khôi phục đã xoá — customers']['Số dòng xuất']).toBe(1);
    expect(byCol['Khôi phục đã xoá — products']['Số dòng xuất']).toBe(1);
  });
});

function customerHeadersCheck(wb: XLSX.WorkBook, sheetName: string): boolean {
  return readSheetHeaders(wb, sheetName).includes('ownerId');
}

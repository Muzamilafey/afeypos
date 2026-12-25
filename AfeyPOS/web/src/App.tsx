import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { lazy, Suspense, useEffect, useState, type ComponentType, type ReactNode } from 'react';
import type { ModuleKey, Permission } from '@afeypos/shared';
import { useAuth } from './lib/auth';
import { api, setIntegrationPin } from './lib/api';
import { AppShell } from './layouts/AppShell';
import { Button, Card, EmptyState, Field, Input, Loading } from './components/ui';

const lazyNamed = (load: () => Promise<any>, name: string) => lazy(async () => ({ default: (await load())[name] as ComponentType<any> }));

function IntegrationPinGate({ checkPath, children }: { checkPath: string; children: ReactNode }) {
  const [pin, setPin] = useState('');
  const [unlocked, setUnlocked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => () => setIntegrationPin(null), []);
  const unlock = async () => {
    setBusy(true);
    setError('');
    try {
      await api(checkPath, { headers: { 'X-Integration-Pin': pin } });
      setIntegrationPin(pin);
      setUnlocked(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'PIN verification failed');
    } finally {
      setBusy(false);
    }
  };
  if (unlocked) return <>{children}</>;
  return <div className="mx-auto mt-12 max-w-md px-4">
    <Card title="Integrations locked">
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); void unlock(); }}>
        <p className="text-sm text-ink-600">Enter the developer PIN to open integration settings.</p>
        <Field label="Developer PIN"><Input type="password" inputMode="numeric" autoComplete="off" maxLength={6} value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 6))} autoFocus /></Field>
        {error && <p className="text-sm text-red-600" role="alert">{error}</p>}
        <Button type="submit" loading={busy} disabled={pin.length !== 6}>Unlock integrations</Button>
      </form>
    </Card>
  </div>;
}
const ForgotPasswordPage = lazyNamed(() => import('./pages/Auth'), 'ForgotPasswordPage');
const LoginPage = lazyNamed(() => import('./pages/Auth'), 'LoginPage');
const SetupPage = lazyNamed(() => import('./pages/Auth'), 'SetupPage');
const ResetPasswordPage = lazyNamed(() => import('./pages/Auth'), 'ResetPasswordPage');
const VerifyEmailPage = lazyNamed(() => import('./pages/Auth'), 'VerifyEmailPage');
const DashboardPage = lazyNamed(() => import('./pages/Dashboard'), 'DashboardPage');
const CommunicationsPage = lazyNamed(() => import('./pages/Communications'), 'CommunicationsPage');
const POSPage = lazyNamed(() => import('./pages/POS'), 'POSPage');
const SaleDetailPage = lazyNamed(() => import('./pages/sales/Sales'), 'SaleDetailPage');
const SalesPage = lazyNamed(() => import('./pages/sales/Sales'), 'SalesPage');
const CashierDeskPage = lazyNamed(() => import('./pages/sales/CashierDesk'), 'CashierDeskPage');
const ShiftsPage = lazyNamed(() => import('./pages/sales/Sales'), 'ShiftsPage');
const ReturnsPage = lazyNamed(() => import('./pages/sales/Returns'), 'ReturnsPage');
const AttendancePage = lazyNamed(() => import('./pages/hr/HR'), 'AttendancePage');
const EmployeeDetailPage = lazyNamed(() => import('./pages/hr/HR'), 'EmployeeDetailPage');
const EmployeesPage = lazyNamed(() => import('./pages/hr/HR'), 'EmployeesPage');
const LeavePage = lazyNamed(() => import('./pages/hr/HR'), 'LeavePage');
const PayrollPage = lazyNamed(() => import('./pages/hr/HR'), 'PayrollPage');
const PayrollRunPage = lazyNamed(() => import('./pages/hr/HR'), 'PayrollRunPage');
const MyWorkPage = lazyNamed(() => import('./pages/hr/HR'), 'MyWorkPage');
const HROperationsPage = lazyNamed(() => import('./pages/hr/HR'), 'HROperationsPage');
const HRReportsPage = lazyNamed(() => import('./pages/hr/HR'), 'HRReportsPage');
const BiometricDevicesPage = lazyNamed(() => import('./pages/hr/HR'), 'BiometricDevicesPage');
const PayoutsPage = lazyNamed(() => import('./pages/Payouts'), 'PayoutsPage');
const SupportPage = lazyNamed(() => import('./pages/Support'), 'SupportPage');
const AccountingPage = lazyNamed(() => import('./pages/accounting/Accounting'), 'AccountingPage');
const LedgerPage = lazyNamed(() => import('./pages/accounting/Accounting'), 'LedgerPage');
const CrmPage = lazyNamed(() => import('./pages/crm/CRM'), 'CrmPage');
const OnlineOrdersPage = lazyNamed(() => import('./pages/OnlineOrders'), 'OnlineOrdersPage');
const StoreSettingsPage = lazyNamed(() => import('./pages/OnlineOrders'), 'StoreSettingsPage');
const StoreStudioPage = lazyNamed(() => import('./pages/StoreStudio'), 'StoreStudioPage');
const RolesPage = lazyNamed(() => import('./pages/settings/Roles'), 'RolesPage');
const PurchasingPage = lazyNamed(() => import('./pages/sales/Purchasing'), 'PurchasingPage');
const DocumentsPage = lazyNamed(() => import('./pages/sales/Documents'), 'DocumentsPage');
const ProductEditPage = lazyNamed(() => import('./pages/inventory/Products'), 'ProductEditPage');
const ProductsPage = lazyNamed(() => import('./pages/inventory/Products'), 'ProductsPage');
const ProductWizardPage = lazyNamed(() => import('./pages/inventory/ProductWizard'), 'ProductWizardPage');
const AdjustmentsPage = lazyNamed(() => import('./pages/inventory/Inventory'), 'AdjustmentsPage');
const LabelsPage = lazyNamed(() => import('./pages/inventory/Inventory'), 'LabelsPage');
const MovementsPage = lazyNamed(() => import('./pages/inventory/Inventory'), 'MovementsPage');
const StockLevelsPage = lazyNamed(() => import('./pages/inventory/Inventory'), 'StockLevelsPage');
const StocktakesPage = lazyNamed(() => import('./pages/inventory/Inventory'), 'StocktakesPage');
const TransfersPage = lazyNamed(() => import('./pages/inventory/Inventory'), 'TransfersPage');
const PartiesPage = lazyNamed(() => import('./pages/parties/Parties'), 'PartiesPage');
const PartyDetailPage = lazyNamed(() => import('./pages/parties/Parties'), 'PartyDetailPage');
const AuditPage = lazyNamed(() => import('./pages/Finance'), 'AuditPage');
const ExpensesPage = lazyNamed(() => import('./pages/Finance'), 'ExpensesPage');
const MpesaPage = lazyNamed(() => import('./pages/Finance'), 'MpesaPage');
const OnlinePaymentsPage = lazyNamed(() => import('./pages/Finance'), 'OnlinePaymentsPage');
const PromotionsPage = lazyNamed(() => import('./pages/Finance'), 'PromotionsPage');
const ReportsPage = lazyNamed(() => import('./pages/Finance'), 'ReportsPage');
const RepairsPage = lazyNamed(() => import('./pages/Finance'), 'RepairsPage');
const AccountPage = lazyNamed(() => import('./pages/settings/Settings'), 'AccountPage');
const BusinessSettingsPage = lazyNamed(() => import('./pages/settings/Settings'), 'BusinessSettingsPage');
const HardwarePage = lazyNamed(() => import('./pages/settings/Settings'), 'HardwarePage');
const IntegrationsPage = lazyNamed(() => import('./pages/settings/Settings'), 'IntegrationsPage');
const LocationsPage = lazyNamed(() => import('./pages/settings/Settings'), 'LocationsPage');
const UsersPage = lazyNamed(() => import('./pages/settings/Settings'), 'UsersPage');
const SyncPage = lazyNamed(() => import('./pages/settings/Sync'), 'SyncPage');
const ReceiptSettingsPage = lazyNamed(() => import('./pages/settings/Receipts'), 'ReceiptSettingsPage');
const CheckoutRulesPage = lazyNamed(() => import('./pages/settings/CheckoutRules'), 'CheckoutRulesPage');
const CardTerminalsPage = lazyNamed(() => import('./pages/settings/CardTerminals'), 'CardTerminalsPage');
const ScalesPage = lazyNamed(() => import('./pages/settings/Scales'), 'ScalesPage');
const AssistantPage = lazyNamed(() => import('./pages/Assistant'), 'AssistantPage');
const HardwareCentrePage = lazyNamed(() => import('./pages/settings/HardwareCentre'), 'HardwareCentrePage');
const FiscalDevicesPage = lazyNamed(() => import('./pages/settings/FiscalDevices'), 'FiscalDevicesPage');
const SoftwareUpdatesPage = lazyNamed(() => import('./pages/settings/SoftwareUpdates'), 'SoftwareUpdatesPage');
const TillButtonsPage = lazyNamed(() => import('./pages/settings/TillButtons'), 'TillButtonsPage');
const CustomerDisplayPage = lazyNamed(() => import('./pages/CustomerDisplay'), 'CustomerDisplayPage');
const CashPaymentsPage = lazyNamed(() => import('./pages/PaymentLedgers'), 'CashPaymentsPage');
const MpesaLogsPage = lazyNamed(() => import('./pages/PaymentLedgers'), 'MpesaLogsPage');
const MpesaReceivedPage = lazyNamed(() => import('./pages/PaymentLedgers'), 'MpesaReceivedPage');
const LoyaltyPage = lazyNamed(() => import('./pages/Loyalty'), 'LoyaltyPage');
const VouchersPage = lazyNamed(() => import('./pages/Loyalty'), 'VouchersPage');
const BarcodeVerifyPage = lazyNamed(() => import('./pages/inventory/Catalog'), 'BarcodeVerifyPage');
const BrandsPage = lazyNamed(() => import('./pages/inventory/Catalog'), 'BrandsPage');
const CategoriesPage = lazyNamed(() => import('./pages/inventory/Catalog'), 'CategoriesPage');
const StockAlertsPage = lazyNamed(() => import('./pages/inventory/Catalog'), 'StockAlertsPage');
const UnitsPage = lazyNamed(() => import('./pages/inventory/Catalog'), 'UnitsPage');
const ImportProductsPage = lazyNamed(() => import('./pages/inventory/ImportProducts'), 'ImportProductsPage');
const StockAnalysisPage = lazyNamed(() => import('./pages/reports/StockAnalysis'), 'StockAnalysisPage');
const ReceiveStockPage = lazyNamed(() => import('./pages/inventory/ReceiveStock'), 'ReceiveStockPage');
const EtimsPage = lazyNamed(() => import('./pages/Etims'), 'EtimsPage');

function Protected({ children }: { children: ReactNode }) {
  const { me, loading } = useAuth();
  const loc = useLocation();
  if (loading) return <Loading />;
  if (!me) return <Navigate to="/login" state={{ from: loc.pathname }} replace />;
  return <>{children}</>;
}

/** UI-level guard; the server enforces the same rules. */
function Gate({ perm, module, children }: { perm?: Permission; module?: ModuleKey; children: ReactNode }) {
  const { can, has } = useAuth();
  if ((perm && !can(perm)) || (module && !has(module))) return <EmptyState title="Not available" icon="shield">You do not have access to this page, or the module is not enabled.</EmptyState>;
  return <>{children}</>;
}

export function App() {
  return (
    <Suspense fallback={<Loading />}>
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route path="/customer-display" element={<CustomerDisplayPage />} />
      <Route path="/register" element={<Navigate to="/setup" replace />} />
      <Route path="/setup" element={<SetupPage />} />
      <Route path="/forgot-password" element={<ForgotPasswordPage />} />
      <Route path="/reset-password" element={<ResetPasswordPage />} />
      <Route path="/verify-email" element={<VerifyEmailPage />} />
      <Route element={<Protected><AppShell /></Protected>}>
        <Route index element={<DashboardPage />} />
        <Route path="pos" element={<Gate perm="sales.create" module="pos"><POSPage /></Gate>} />
        <Route path="sales" element={<Gate perm="sales.read"><SalesPage /></Gate>} />
        <Route path="cashier-desk" element={<Gate perm="sales.cashier" module="pos"><CashierDeskPage /></Gate>} />
        <Route path="sales/:id" element={<Gate perm="sales.read"><SaleDetailPage /></Gate>} />
        <Route path="returns" element={<Gate perm="sales.read" module="pos"><ReturnsPage /></Gate>} />
        <Route path="shifts" element={<Gate perm="shifts.open"><ShiftsPage /></Gate>} />
        <Route path="documents/:type" element={<Gate perm="sales.read"><DocumentsPage /></Gate>} />
        <Route path="repairs" element={<Gate module="repairs"><RepairsPage /></Gate>} />
        <Route path="products" element={<Gate perm="products.read"><ProductsPage /></Gate>} />
        <Route path="products/import" element={<Gate perm="products.manage"><ImportProductsPage /></Gate>} />
        <Route path="products/new" element={<Gate perm="products.manage"><ProductWizardPage /></Gate>} />
        <Route path="products/new/classic" element={<Gate perm="products.manage"><ProductEditPage /></Gate>} />
        <Route path="products/:id" element={<Gate perm="products.read"><ProductEditPage /></Gate>} />
        <Route path="inventory" element={<Gate perm="inventory.read"><StockLevelsPage /></Gate>} />
        <Route path="inventory/receive" element={<Gate perm="inventory.receive" module="inventory"><ReceiveStockPage /></Gate>} />
        <Route path="inventory/units" element={<Gate perm="products.read"><UnitsPage /></Gate>} />
        <Route path="inventory/categories" element={<Gate perm="products.read"><CategoriesPage /></Gate>} />
        <Route path="inventory/brands" element={<Gate perm="products.read"><BrandsPage /></Gate>} />
        <Route path="inventory/alerts" element={<Gate perm="inventory.read"><StockAlertsPage /></Gate>} />
        <Route path="inventory/barcode-verify" element={<Gate perm="products.read"><BarcodeVerifyPage /></Gate>} />
        <Route path="inventory/movements" element={<Gate perm="inventory.read"><MovementsPage /></Gate>} />
        <Route path="inventory/adjustments" element={<Gate perm="inventory.adjust"><AdjustmentsPage /></Gate>} />
        <Route path="inventory/transfers" element={<Gate perm="inventory.transfer" module="stockTransfers"><TransfersPage /></Gate>} />
        <Route path="inventory/stocktakes" element={<Gate perm="inventory.stocktake" module="stocktake"><StocktakesPage /></Gate>} />
        <Route path="labels" element={<Gate perm="products.read" module="labels"><LabelsPage mode="hub" /></Gate>} />
        <Route path="labels/designer" element={<Gate perm="products.read" module="labels"><LabelsPage mode="designer" /></Gate>} />
        <Route path="labels/batch" element={<Gate perm="products.read" module="labels"><LabelsPage mode="batch" /></Gate>} />
        <Route path="labels/jobs" element={<Gate perm="products.read" module="labels"><LabelsPage mode="jobs" /></Gate>} />
        <Route path="labels/templates" element={<Gate perm="products.read" module="labels"><LabelsPage mode="templates" /></Gate>} />
        <Route path="purchasing" element={<Gate perm="purchasing.read" module="purchasing"><PurchasingPage tab="orders" /></Gate>} />
        <Route path="purchasing/quotations" element={<Gate perm="purchasing.read" module="purchasing"><PurchasingPage tab="quotations" /></Gate>} />
        <Route path="purchasing/receiving" element={<Gate perm="purchasing.read" module="purchasing"><PurchasingPage tab="receiving" /></Gate>} />
        <Route path="customers" element={<Gate perm="customers.read"><PartiesPage kind="customer" /></Gate>} />
        <Route path="customers/:id" element={<Gate perm="customers.read"><PartyDetailPage kind="customer" /></Gate>} />
        <Route path="suppliers" element={<Gate perm="suppliers.read"><PartiesPage kind="supplier" /></Gate>} />
        <Route path="suppliers/:id" element={<Gate perm="suppliers.read"><PartyDetailPage kind="supplier" /></Gate>} />
        <Route path="promotions" element={<Gate perm="prices.manage" module="promotions"><PromotionsPage /></Gate>} />
        <Route path="reports" element={<Gate perm="reports.read"><ReportsPage /></Gate>} />
        {/* One report per menu entry; each report's data checks its own permission (HR, accounts, stock…). */}
        <Route path="reports/stock-analysis" element={<Gate perm="inventory.read" module="reports"><StockAnalysisPage /></Gate>} />
        <Route path="reports/:view" element={<Gate module="reports"><ReportsPage /></Gate>} />
        <Route path="expenses" element={<Gate perm="expenses.manage"><ExpensesPage /></Gate>} />
        <Route path="payments/mpesa" element={<Gate perm="payments.reconcile" module="mpesa"><MpesaPage /></Gate>} />
        <Route path="payments/mpesa/received" element={<Gate perm="payments.reconcile" module="mpesa"><MpesaReceivedPage /></Gate>} />
        <Route path="payments/mpesa/logs" element={<Gate perm="payments.reconcile" module="mpesa"><MpesaLogsPage /></Gate>} />
        <Route path="payments/cash" element={<Gate perm="payments.reconcile"><CashPaymentsPage /></Gate>} />
        <Route path="payments/online" element={<Gate perm="payments.reconcile" module="payments"><OnlinePaymentsPage /></Gate>} />
        <Route path="online-orders" element={<Gate perm="orders.manage" module="onlineStore"><OnlineOrdersPage /></Gate>} />
        <Route path="settings/online-shop" element={<Gate perm="settings.manage" module="onlineStore"><StoreSettingsPage /></Gate>} />
        <Route path="settings/store-studio" element={<Gate perm="settings.manage" module="onlineStore"><StoreStudioPage /></Gate>} />
        <Route path="accounting" element={<Gate perm="accounting.read" module="accounting"><AccountingPage /></Gate>} />
        <Route path="accounting/ledger/:code" element={<Gate perm="accounting.read" module="accounting"><LedgerPage /></Gate>} />
        <Route path="communications" element={<Gate perm="comms.send"><CommunicationsPage /></Gate>} />
        <Route path="crm" element={<Gate perm="customers.read" module="crm"><CrmPage /></Gate>} />
        <Route path="payments/payouts" element={<Gate perm="payouts.request" module="mpesa"><PayoutsPage /></Gate>} />
        <Route path="hr/employees" element={<Gate perm="hr.manage" module="hr"><EmployeesPage /></Gate>} />
        <Route path="hr/employees/:id" element={<Gate perm="hr.manage" module="hr"><EmployeeDetailPage /></Gate>} />
        <Route path="hr/payroll" element={<Gate perm="payroll.manage" module="hr"><PayrollPage /></Gate>} />
        <Route path="hr/payroll/:id" element={<Gate perm="payroll.manage" module="hr"><PayrollRunPage /></Gate>} />
        <Route path="hr/leave" element={<Gate perm="hr.manage" module="hr"><LeavePage /></Gate>} />
        <Route path="hr/attendance" element={<Gate perm="hr.manage" module="hr"><AttendancePage /></Gate>} />
        <Route path="my-work" element={<Gate module="hr"><MyWorkPage /></Gate>} />
        <Route path="hr/recruitment" element={<Gate perm="hr.manage" module="hr"><HROperationsPage feature="recruitment" /></Gate>} />
        <Route path="hr/performance" element={<Gate perm="hr.manage" module="hr"><HROperationsPage feature="performance" /></Gate>} />
        <Route path="hr/assets" element={<Gate perm="hr.manage" module="hr"><HROperationsPage feature="assets" /></Gate>} />
        <Route path="hr/training" element={<Gate perm="hr.manage" module="hr"><HROperationsPage feature="training" /></Gate>} />
        <Route path="hr/settings" element={<Gate perm="settings.manage" module="hr"><HROperationsPage feature="settings" /></Gate>} />
        <Route path="hr/reports" element={<Gate perm="hr.manage" module="hr"><HRReportsPage /></Gate>} />
        <Route path="hr/devices" element={<Gate perm="hardware.manage" module="hr"><BiometricDevicesPage /></Gate>} />
        <Route path="etims" element={<Gate perm="reports.financial" module="etims"><IntegrationPinGate checkPath="/fiscal/devices"><EtimsPage /></IntegrationPinGate></Gate>} />
        <Route path="audit" element={<Gate perm="audit.read"><AuditPage /></Gate>} />
        <Route path="settings" element={<Gate perm="settings.manage"><BusinessSettingsPage /></Gate>} />
        <Route path="settings/software-updates" element={<Gate perm="settings.manage"><SoftwareUpdatesPage /></Gate>} />
        <Route path="settings/receipts" element={<Gate perm="settings.manage" module="pos"><ReceiptSettingsPage /></Gate>} />
        <Route path="settings/till-buttons" element={<Gate perm="settings.manage" module="pos"><TillButtonsPage /></Gate>} />
        <Route path="loyalty" element={<Gate perm="customers.read" module="loyalty"><LoyaltyPage /></Gate>} />
        <Route path="vouchers" element={<Gate perm="vouchers.manage"><VouchersPage /></Gate>} />
        <Route path="settings/checkout-rules" element={<Gate perm="settings.manage" module="pos"><CheckoutRulesPage /></Gate>} />
        <Route path="settings/payments/terminals" element={<Gate perm="terminals.manage" module="pos"><CardTerminalsPage /></Gate>} />
        <Route path="payments/card-terminals" element={<Gate perm="terminals.reconcile" module="pos"><CardTerminalsPage /></Gate>} />
        <Route path="settings/users" element={<Gate perm="users.manage"><UsersPage /></Gate>} />
        <Route path="settings/roles" element={<Gate perm="users.manage"><RolesPage /></Gate>} />
        <Route path="settings/locations" element={<Gate perm="branches.manage"><LocationsPage /></Gate>} />
        <Route path="settings/sync" element={<Gate perm="settings.manage"><SyncPage /></Gate>} />
        <Route path="settings/integrations" element={<Gate perm="integrations.manage"><IntegrationPinGate checkPath="/settings/integrations"><IntegrationsPage /></IntegrationPinGate></Gate>} />
        <Route path="settings/hardware" element={<Gate perm="hardware.manage"><HardwarePage /></Gate>} />
 <Route path="assistant" element={<Gate perm="assistant.use"><AssistantPage /></Gate>} />
        <Route path="settings/hardware/scales" element={<Gate perm="hardware.manage"><ScalesPage /></Gate>} />
        <Route path="settings/hardware/compatibility" element={<Gate perm="hardware.manage"><HardwareCentrePage /></Gate>} />
        <Route path="settings/fiscal" element={<Gate perm="reports.financial" module="etims"><IntegrationPinGate checkPath="/fiscal/devices"><FiscalDevicesPage /></IntegrationPinGate></Gate>} />
        <Route path="account" element={<AccountPage />} />
        <Route path="support" element={<SupportPage />} />
        <Route path="*" element={<EmptyState title="Page not found" />} />
      </Route>
    </Routes>
    </Suspense>
  );
}

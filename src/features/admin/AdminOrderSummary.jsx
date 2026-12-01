import { useState } from 'react';
import { formatSignedAmount } from '../orders/amountFormat.js';
import { shiftDateInput } from '../../dateUtils';
import { aggregateOrdersByFloor, aggregateOrdersByItem, duplicateItemLabelKeys, filterOrdersByVendor, formatOrderItemLabel, groupOrdersByFloor, ORDER_SUMMARY_TABS } from './orderSummary.js';
import LoadingNote from '../../components/ui/LoadingNote';

export default function AdminOrderSummary({
  selectedOrderDate,
  onDateChange,
  adminSummary,
  adminSummaryLoading,
  adminSummaryError,
  aggregatedOrders
}) {
  const [activeTab, setActiveTab] = useState('detail');
  const [vendorFilter, setVendorFilter] = useState('');
  // One vendor per day is the norm: name it once under the title instead of on every line.
  const {
    vendorNames,
    activeVendor,
    vendorTotals,
    visibleOrders,
    activeTotals: visibleTotals
  } = filterOrdersByVendor(adminSummary.todayOrders, vendorFilter);
  const visibleAggregatedOrders = activeVendor ? aggregateOrdersByFloor(visibleOrders) : aggregatedOrders;
  const totalOrdersByItem = aggregateOrdersByItem(visibleOrders);
  const totalItemCount = totalOrdersByItem.reduce((sum, { quantity }) => sum + quantity, 0);
  const duplicateLabels = duplicateItemLabelKeys(visibleOrders);
  const itemVendor = (vendor) => (vendorNames.length > 1 && !activeVendor ? vendor : '');

  return (
<>
                <div className="bg-white p-4 rounded-2xl shadow-sm border border-emerald-900/10 space-y-3">
                  <div className="flex flex-wrap justify-between items-center gap-3">
                    <div className="min-w-0">
                      <h3 className="font-bold text-base text-[#2C4A3E]">📋 訂單總覽</h3>
                      {vendorNames.length > 0 && <p className="mt-0.5 text-xs font-semibold text-slate-600">{vendorNames.join('、')}</p>}
                    </div>
                    <div className="flex min-w-0 items-center gap-1 rounded-2xl border border-gray-200 bg-white p-1 shadow-sm">
                      <button
                        type="button"
                        aria-label="前一天"
                        title="前一天"
                        onClick={() => onDateChange(shiftDateInput(selectedOrderDate, -1))}
                        className="inline-flex min-h-[2.75rem] min-w-[2.75rem] items-center justify-center rounded-xl text-lg font-bold text-emerald-800 transition hover:bg-emerald-50 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                      >
                        ◀
                      </button>
                      <label className="flex min-w-0 items-center" htmlFor="admin-order-date">
                        <span className="sr-only">訂單日期</span>
                      <input
                        id="admin-order-date"
                        aria-label="訂單日期"
                        type="date"
                        value={selectedOrderDate}
                        onChange={(e) => onDateChange(e.target.value)}
                        className="min-w-0 rounded-xl border-0 bg-transparent px-2.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                      />
                      </label>
                      <button
                        type="button"
                        aria-label="後一天"
                        title="後一天"
                        onClick={() => onDateChange(shiftDateInput(selectedOrderDate, 1))}
                        className="inline-flex min-h-[2.75rem] min-w-[2.75rem] items-center justify-center rounded-xl text-lg font-bold text-emerald-800 transition hover:bg-emerald-50 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                      >
                        ▶
                      </button>
                    </div>
                  </div>
                </div>

                {adminSummaryLoading ? (
                  <LoadingNote label="訂單總覽" />
                ) : adminSummaryError ? (
                  <div className="bg-rose-50 p-4 rounded-2xl border border-rose-200 text-center text-sm text-rose-800">
                    {adminSummaryError}
                  </div>
                ) : (
                  <>
                    {vendorNames.length > 1 && (
                      <div className="flex gap-1 rounded-2xl border border-gray-200 bg-white p-1 shadow-sm" role="group" aria-label="依店家檢視">
                        {[{ vendor: '', label: '全部' }, ...vendorTotals.map((total) => ({ ...total, label: total.vendor }))].map(({ vendor, label, quantity }) => (
                          <button
                            key={vendor || 'all'}
                            type="button"
                            aria-pressed={activeVendor === vendor}
                            onClick={() => setVendorFilter(vendor)}
                            className={`min-h-[2.75rem] flex-1 rounded-xl px-2 py-2 text-xs font-bold transition ${activeVendor === vendor
                              ? 'bg-emerald-700 text-white shadow-sm'
                              : 'text-gray-600 hover:bg-emerald-50'}`}
                          >
                            {label}
                            {vendor && <span className="ml-1 font-normal">{quantity} 份</span>}
                          </button>
                        ))}
                      </div>
                    )}
                    <div className="grid grid-cols-2 gap-2">
                      <div className="bg-white p-3 rounded-2xl shadow-sm border border-emerald-900/10">
                        <div className="text-xs text-gray-500">{activeVendor ? `${activeVendor} 份數` : '總份數'}</div>
                        <div className="text-xl font-bold text-[#2C4A3E]">{visibleTotals ? visibleTotals.quantity : adminSummary.totalItems}</div>
                      </div>
                      <div className="bg-white p-3 rounded-2xl shadow-sm border border-emerald-900/10">
                        <div className="text-xs text-gray-500">{activeVendor ? `${activeVendor} 金額` : '總金額'}</div>
                        <div className="text-xl font-bold text-[#2C4A3E]">{formatSignedAmount(visibleTotals ? visibleTotals.amount : adminSummary.totalAmount)}</div>
                      </div>
                    </div>
                    {vendorNames.length > 1 && !activeVendor && (
                      <p className="px-1 text-xs text-slate-600">
                        {vendorTotals.map(({ vendor, quantity, amount }) => `${vendor} ${quantity} 份 ${formatSignedAmount(amount)}`).join('・')}
                      </p>
                    )}

                    <div className="flex gap-1 rounded-2xl border border-gray-200 bg-white p-1 shadow-sm" role="tablist" aria-label="訂單總覽檢視">
                      {ORDER_SUMMARY_TABS.map((tab) => (
                        <button
                          key={tab.id}
                          type="button"
                          role="tab"
                          aria-selected={activeTab === tab.id}
                          onClick={() => setActiveTab(tab.id)}
                          className={`flex-1 rounded-xl px-2 py-2.5 text-xs font-bold transition ${activeTab === tab.id
                            ? 'bg-[#2C4A3E] text-white shadow-sm'
                            : 'text-gray-600 hover:bg-emerald-50'}`}
                        >
                          {tab.label}
                        </button>
                      ))}
                    </div>

                    {activeTab === 'detail' && (
                      <div className="bg-white p-4 rounded-2xl shadow-sm border border-emerald-900/10 space-y-3">
                        {visibleOrders.length === 0 ? (
                          <p className="text-xs text-gray-400 text-center py-4">此日期尚無訂單</p>
                        ) : (
                          <div className="space-y-4">
                            {groupOrdersByFloor(visibleOrders).map(({ floor, orders }) => (
                              <div key={floor} className="space-y-2">
                                <h4 className="text-sm font-bold text-emerald-800 border-b border-emerald-100 pb-1">{floor} 訂單</h4>
                                {orders.map((o, idx) => (
                                  <div key={idx} className="flex justify-between items-center text-xs p-3 border border-gray-100 bg-gray-50/80 rounded-xl hover:bg-emerald-50/50 transition-colors">
                                    <div>
                                      <div className="font-bold text-gray-800">
                                        {o.name}
                                        {o.note && <span className="ml-2 text-amber-800 bg-amber-50 px-1.5 py-0.5 rounded border border-amber-200 font-normal shadow-sm">📝 {o.note}</span>}
                                      </div>
                                      <div className="text-gray-600 mt-1">
                                        {formatOrderItemLabel({ itemName: o.display_item_name || o.item_name, vendor: itemVendor(o.item_vendor || o.vendor), variantKey: o.item_variant_key })} <span className="bg-gray-200 px-1.5 py-0.5 rounded font-bold text-gray-700">x {o.quantity}</span>
                                      </div>
                                      {duplicateLabels.has(JSON.stringify([o.display_item_name || o.item_name || '', o.item_vendor || o.vendor || '', o.item_variant_key || ''])) && <p className="mt-1 text-[11px] text-slate-600">品項識別 {o.item_code || '不同'}</p>}
                                      {o.item_name_resolved === false && <p className="mt-1 text-[11px] text-amber-800" title={o.item_name_resolution_status || 'not_found'}>菜單身份未確認，保留原始名稱且不與其他訂單合併</p>}
                                    </div>
                                    <span className="font-bold bg-emerald-100 text-emerald-800 px-2 py-1 rounded-lg text-xs border border-emerald-200 shadow-sm">
                                      {formatSignedAmount(o.subtotal)}
                                    </span>
                                  </div>
                                ))}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}

                    {activeTab === 'floorCount' && (
                      <div className="bg-white p-4 rounded-2xl shadow-sm border border-emerald-900/10 space-y-3">
                        {visibleAggregatedOrders.length === 0 ? (
                          <p className="text-xs text-gray-400 text-center py-4">此日期尚無訂單</p>
                        ) : (
                          <div className="space-y-4">
                            {visibleAggregatedOrders.map(({ floor, items }) => (
                              <section key={floor} className="space-y-2">
                                <h4 className="text-sm font-bold text-emerald-800 border-b border-emerald-100 pb-1">{floor} 訂單</h4>
                                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                                  {items.map(({ itemName, identityKey, vendor, variantKey, itemCode, showIdentityCode, quantity, resolved, resolutionStatus }) => (
                                    <div key={`${floor}-${identityKey}`} className="flex min-w-0 items-center justify-between gap-3 rounded-xl border border-emerald-100 bg-emerald-50/60 p-2.5">
                                      <span className="min-w-0 break-words text-xs font-bold text-emerald-900">{formatOrderItemLabel({ itemName, vendor: itemVendor(vendor), variantKey })}{showIdentityCode && <span className="mt-1 block text-[11px] font-medium text-slate-600">品項識別 {itemCode || '不同'}</span>}{resolved === false && <span className="mt-1 block text-[11px] font-medium text-amber-800" title={resolutionStatus}>身份未確認；原始名稱獨立保留</span>}</span>
                                      <span className="shrink-0 rounded-md border border-emerald-200 bg-white px-2 py-0.5 text-xs font-extrabold text-emerald-700 shadow-sm">
                                        × {quantity}
                                      </span>
                                    </div>
                                  ))}
                                </div>
                              </section>
                            ))}
                          </div>
                        )}
                      </div>
                    )}

                    {activeTab === 'totalCount' && (
                      <div className="bg-white p-4 rounded-2xl shadow-sm border border-emerald-900/10 space-y-3">
                        {totalOrdersByItem.length === 0 ? (
                          <p className="text-xs text-gray-400 text-center py-4">此日期尚無訂單</p>
                        ) : (
                          <>
                            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                              {totalOrdersByItem.map(({ itemName, identityKey, vendor, variantKey, itemCode, showIdentityCode, quantity, resolved, resolutionStatus }) => (
                                <div key={identityKey} className="flex min-w-0 items-center justify-between gap-3 rounded-xl border border-emerald-100 bg-emerald-50/60 p-2.5">
                                  <span className="min-w-0 break-words text-xs font-bold text-emerald-900">{formatOrderItemLabel({ itemName, vendor: itemVendor(vendor), variantKey })}{showIdentityCode && <span className="mt-1 block text-[11px] font-medium text-slate-600">品項識別 {itemCode || '不同'}</span>}{resolved === false && <span className="mt-1 block text-[11px] font-medium text-amber-800" title={resolutionStatus}>身份未確認；原始名稱獨立保留</span>}</span>
                                  <span className="shrink-0 rounded-md border border-emerald-200 bg-white px-2 py-0.5 text-xs font-extrabold text-emerald-700 shadow-sm">
                                    × {quantity}
                                  </span>
                                </div>
                              ))}
                            </div>
                            <div className="border-t border-emerald-100 pt-3 text-right text-sm font-bold text-emerald-900">
                              總計 {totalItemCount} 份
                            </div>
                          </>
                        )}
                      </div>
                    )}
                  </>
                )}
              </>
  );
}

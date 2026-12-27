/** 显示排序：最新在最上面（默认）或最旧在最上面。选择按页面持久化。 */
export type SortOrder = "newest" | "oldest";

export const DEFAULT_SORT_ORDER: SortOrder = "newest";

export function loadSortOrder(storageKey: string): SortOrder {
  try {
    const saved = localStorage.getItem(storageKey);
    return saved === "oldest" || saved === "newest" ? saved : DEFAULT_SORT_ORDER;
  } catch {
    return DEFAULT_SORT_ORDER;
  }
}

export function saveSortOrder(storageKey: string, order: SortOrder): void {
  try {
    localStorage.setItem(storageKey, order);
  } catch {
    // 持久化失败不影响当前页面排序
  }
}

/** items 为时间升序（旧→新）时，按排序返回显示顺序，不修改原数组。 */
export function inDisplayOrder<T>(items: readonly T[], order: SortOrder): T[] {
  return order === "newest" ? [...items].reverse() : [...items];
}

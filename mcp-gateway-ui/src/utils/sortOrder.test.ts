import { describe, expect, it } from "vitest";
import { DEFAULT_SORT_ORDER, inDisplayOrder } from "./sortOrder";

describe("sortOrder", () => {
  it("defaults to newest first", () => {
    expect(DEFAULT_SORT_ORDER).toBe("newest");
    expect(inDisplayOrder([1, 2, 3], DEFAULT_SORT_ORDER)).toEqual([3, 2, 1]);
  });

  it("keeps chronological order for oldest first without mutating input", () => {
    const items = [1, 2, 3];
    expect(inDisplayOrder(items, "oldest")).toEqual([1, 2, 3]);
    expect(inDisplayOrder(items, "newest")).toEqual([3, 2, 1]);
    expect(items).toEqual([1, 2, 3]);
  });
});

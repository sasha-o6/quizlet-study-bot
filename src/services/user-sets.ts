type TSetBase = { id: number; createdAt: Date };

export type TUserSet<TSet extends TSetBase> = TSet & { addedAt: Date };

/**
 * Merges a user's own sets (`User.sets`) and saved sets (`User.savedSets` → `SavedSet` rows)
 * into one list de-duplicated by set id. `addedAt` is when this user added the set:
 * `SavedSet.addedAt` for saved sets, `Set.createdAt` for own sets; the latest one wins.
 * Keep in sync with backend/src/user-sets.ts.
 */
export function mergeUserSets<TSet extends TSetBase>(
  ownSets: TSet[],
  savedSets: { addedAt: Date; set: TSet }[]
): TUserSet<TSet>[] {
  const byId = new Map<number, TUserSet<TSet>>();
  const put = (set: TSet, addedAt: Date) => {
    const prev = byId.get(set.id);
    if (!prev || prev.addedAt < addedAt) byId.set(set.id, { ...set, addedAt });
  };
  ownSets.forEach((s) => put(s, s.createdAt));
  savedSets.forEach((r) => put(r.set, r.addedAt));
  return Array.from(byId.values());
}

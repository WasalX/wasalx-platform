export type GroupAboutDetails = {
  version: number;
  owner: { id: string; name: string } | null;
  tags: string[];
  note: string | null;
};
export type GroupAboutForm = {
  ownerUserId: string;
  tags: string[];
  note: string;
};

export const groupAboutForm = (details: GroupAboutDetails): GroupAboutForm => ({
  ownerUserId: details.owner?.id ?? "",
  tags: details.tags,
  note: details.note ?? "",
});

const same = (left: unknown, right: unknown) =>
  JSON.stringify(left) === JSON.stringify(right);

export const sameGroupAbout = (left: GroupAboutForm, right: GroupAboutForm) =>
  left.ownerUserId === right.ownerUserId &&
  left.note.trim() === right.note.trim() &&
  same(left.tags, right.tags);

/** After someone else saved first: only what this person changed stays on top of the newer answers. */
export function mergeGroupAbout(
  before: GroupAboutForm,
  mine: GroupAboutForm,
  theirs: GroupAboutForm,
): Partial<GroupAboutForm> {
  return {
    ...(mine.ownerUserId === before.ownerUserId
      ? {}
      : { ownerUserId: mine.ownerUserId }),
    ...(mine.note === before.note ? {} : { note: mine.note }),
    ...(same(mine.tags, before.tags)
      ? {}
      : {
          tags: [
            ...theirs.tags.filter(
              (tag) => mine.tags.includes(tag) || !before.tags.includes(tag),
            ),
            ...mine.tags.filter(
              (tag) => !before.tags.includes(tag) && !theirs.tags.includes(tag),
            ),
          ],
        }),
  };
}

/** The changes that a save which has just finished did not carry. */
export const laterGroupAbout = (
  sent: GroupAboutForm,
  changes: Partial<GroupAboutForm>,
): Partial<GroupAboutForm> =>
  Object.fromEntries(
    Object.entries(changes).filter(
      ([key, value]) => !same(value, sent[key as keyof GroupAboutForm]),
    ),
  );

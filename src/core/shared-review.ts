import type { Decisions, Group, Mark } from './image-review';
import type { Rect } from './types';
import { native } from './runtime';

const names = { accepted: '通过', rejected: '拒绝', pending: '待审', hold:'待定',retouch:'修图',recrop:'重裁',retag:'重标',duplicate:'疑似重复' } as const;
export const codes = { 通过: 'accepted', 拒绝: 'rejected', 待审: 'pending',待定:'hold',修图:'retouch',重裁:'recrop',重标:'retag',疑似重复:'duplicate' } as const;
interface SharedMark { decision: keyof typeof names; crop: Rect | null }
interface Progress { revision: number; marks: Record<string, SharedMark | null>; labels: Record<string, string> }
interface Saved { marks: Decisions; label: string }
type Updates = Record<string, Mark | null>;

export function sharedReview(workspace: string) {
  const revisions = new WeakMap<Group, number>();
  let tail = Promise.resolve();
  function serial<T>(action: () => Promise<T>): Promise<T> {
    const result = tail.then(action);
    // The caller handles the error, and an explicit refresh must still be possible.
    tail = result.then(() => undefined, () => undefined);
    return result;
  }
  async function read(group: Group): Promise<Progress> {
    const data = await native<Progress>('review_read', { workspace, scope: group.scope });
    if (!Number.isSafeInteger(data?.revision) || !data.marks || !data.labels) throw new Error('终审记录格式无效');
    return data;
  }
  async function write(group: Group, updates: Updates, label: string): Promise<void> {
    const revision = revisions.get(group);
    if (revision === undefined) throw new Error('请先同步终审进度');
    const marks = Object.fromEntries(Object.entries(updates).map(([id, mark]) =>
      [id, mark ? { decision: codes[mark.decision], crop: mark.crop } : null]));
    const next = await native<number>('review_write', { workspace, scope: group.scope,
      change: { batch: group.key, revision, marks, label } });
    if (next !== revision + 1) throw new Error('终审版本不一致，请同步进度');
    revisions.set(group, next);
  }
  return {
    open: (group: Group, local: Saved) => serial(async () => {
      const state = await read(group);
      revisions.set(group, state.revision);
      const marks: Decisions = {};
      const migrate: Decisions = {};
      for (const { id,legacy } of group.images) {
        const item = state.marks[id]===undefined && legacy ? state.marks[legacy] : state.marks[id];
        if(item && state.marks[id]===undefined) migrate[id]={decision:names[item.decision],crop:item.crop};
        if (item) marks[id] = { decision: names[item.decision], crop: item.crop };
        if (item === undefined && local.marks[id]) {
          marks[id] = local.marks[id];
          migrate[id] = local.marks[id];
        }
      }
      const label = state.labels[group.key] || local.label;
      if (Object.keys(migrate).length) await write(group, migrate, label);
      return { marks, label };
    }),
    save: (group: Group, updates: Updates, label: string) => serial(() => write(group, updates, label)),
    check: (group: Group) => serial(async () => {
      const revision = (await read(group)).revision;
      if (revision !== revisions.get(group)) throw new Error('终审进度已更新，请同步进度后再导出');
      return { workspace, scope: group.scope, revision };
    }),
  };
}

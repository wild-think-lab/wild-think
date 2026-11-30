/**
 * 面试题库：从 markdown 正文里解析出"问题 + 标签"。
 * 约定：每个二级标题就是一个问题，标题下面紧跟一行
 * <p class="q-tags"><span class="q-tag is-high">高频</span><span class="q-tag">基础</span></p>
 */
export type QuestionTag = { text: string; high: boolean };
export type Question = { title: string; tags: QuestionTag[]; high: boolean };

const TAG_RE = /<span class="q-tag([^"]*)"[^>]*>([^<]+)<\/span>/g;

export function questionsOf(body: string): Question[] {
  const parts = body.split(/^## +/m);
  parts.shift();
  return parts.map((block) => {
    const title = block.split('\n')[0].trim();
    const tags: QuestionTag[] = [];
    for (const m of block.matchAll(TAG_RE)) {
      tags.push({ text: m[2].trim(), high: m[1].includes('is-high') });
    }
    return { title, tags, high: tags.some((t) => t.high) };
  });
}

export function statsOf(body: string) {
  const qs = questionsOf(body);
  return { total: qs.length, high: qs.filter((q) => q.high).length };
}

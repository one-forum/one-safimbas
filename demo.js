import { pageSize, commentPageSize, reviewStatus } from './model.js';

const key = 'one-safimbas-preview-v1';
const now = Date.now();
const examples = {
  'example-1': {
    author: 'Полночь', title: 'Иногда я скучаю по человеку, с которым сам перестал общаться',
    body: 'Уже прошло полгода. Вчера услышал нашу песню в магазине и понял, что до сих пор мысленно рассказываю ему, как прошёл мой день.', tags: ['loneliness','love'],
    score: 24, saves: 8, comments: 2, publishedAt: now - 36 * 60000, status: 'public'
  },
  'example-2': {
    author: 'Лис', title: 'Мне стыдно за одну маленькую ложь',
    body: 'На встрече сказал, что всё отлично, хотя давно хотел признаться друзьям, как мне тяжело. Они бы, наверное, поняли. В следующий раз попробую сказать прямо.', tags: ['shame','guilt'],
    score: 15, saves: 3, comments: 0, publishedAt: now - 85 * 60000, status: 'public'
  },
  'example-3': {
    author: 'Тихий человек', title: 'Я наконец сделал то, чего боялся',
    body: 'Записался на танцы и пришёл один. Первые десять минут хотел сбежать, а потом кто-то улыбнулся и позвал в пару. Теперь жду следующего занятия.', tags: ['fear','joy'],
    score: 7, saves: 2, comments: 0, publishedAt: now - 150 * 60000, status: 'public'
  }
};

export function createDemo() {
  const initial = {
    posts: examples, reactions: {}, account: false,
    threads: {'example-1': {
      'reply-1': {author:'Корица', body:'У меня тоже так было. Иногда просто хочется узнать, как человек там.', parentId:'', status:'public', createdAt:now - 20 * 60000},
      'reply-2': {author:'Полночь', body:'Да. Повседневные мелочи почему-то вспоминаются чаще всего.', parentId:'reply-1', status:'public', createdAt:now - 11 * 60000}
    }}
  };
  let state;
  try { state = JSON.parse(localStorage.getItem(key)) || initial; }
  catch { state = initial; }
  const persist = () => localStorage.setItem(key, JSON.stringify(state));
  const rows = entries => Object.entries(entries).map(([id, value]) => ({id, ...value}));
  const page = (items, cursor, size) => {
    const offset = cursor || 0;
    return {items:items.slice(offset, offset + size), next:items.length > offset + size ? offset + size : null};
  };
  const mark = id => state.reactions[id] ?? {vote:0, saved:false};
  return {
    demo:true, account:() => state.account ? {email:'Демо-аккаунт'} : null,
    async isModerator() { return state.account; },
    async login() { state.account = true; persist(); },
    async google() { state.account = true; persist(); },
    async logout() { state.account = false; persist(); },
    async reset() { throw new Error('В демо письма не отправляются.'); },
    async feed(category, cursor) {
      return page(rows(state.posts).filter(post => post.status === 'public' && (!category || post.tags.includes(category)))
        .sort((a,b) => b.publishedAt - a.publishedAt), cursor, pageSize);
    },
    async post(id) { return state.posts[id]?.status === 'public' ? {id,...state.posts[id]} : null; },
    async reactions(ids) { return new Map(ids.map(id => [id, mark(id)])); },
    async react(id, action) {
      const post = state.posts[id];
      if (post?.status !== 'public') throw new Error('Признание недоступно.');
      const before = mark(id);
      const after = {...before};
      if (action === 'save') {
        if (!state.account) throw new Error('Войдите, чтобы сохранить признание.');
        after.saved = !before.saved;
      } else {
        after.vote = before.vote === action ? 0 : action;
      }
      post.saves += Number(after.saved) - Number(before.saved);
      post.score += after.vote - before.vote;
      state.reactions[id] = after;
      persist();
      return {reaction:after, score:post.score, saves:post.saves};
    },
    async saved(cursor) {
      return page(rows(state.posts).filter(post => post.status === 'public' && mark(post.id).saved), cursor, pageSize);
    },
    async submitPost(data) {
      const id = crypto.randomUUID();
      const status = reviewStatus(data.author, data.title, data.body);
      state.posts[id] = {...data, status, publishedAt:Date.now(), createdAt:Date.now(), score:0, saves:0, comments:0};
      persist();
      return {id,status};
    },
    async comments(id, cursor) {
      const posts = rows(state.threads[id] || {}).filter(item => item.status === 'public');
      posts.sort((a,b) => a.createdAt - b.createdAt);
      return page(posts, cursor, commentPageSize);
    },
    async submitComment(postId, data) {
      const post = state.posts[postId];
      if (post?.status !== 'public') throw new Error('Обсуждение недоступно.');
      const id = crypto.randomUUID();
      const status = reviewStatus(data.author, data.body);
      state.threads[postId] ??= {};
      state.threads[postId][id] = {...data, status, createdAt:Date.now()};
      if (status === 'public') post.comments++;
      persist();
      return {id,status};
    },
    async pending() {
      const posts = rows(state.posts).filter(item => item.status === 'pending');
      const comments = Object.entries(state.threads).flatMap(([postId, entries]) =>
        rows(entries).filter(item => item.status === 'pending').map(item => ({...item,postId})));
      return [...posts,...comments].sort((a,b) => a.createdAt - b.createdAt);
    },
    async moderate(item, status) {
      const target = item.postId ? state.threads[item.postId]?.[item.id] : state.posts[item.id];
      if (!target || target.status !== 'pending') throw new Error('Материал уже обработан.');
      if (item.postId && status === 'public') {
        const post = state.posts[item.postId];
        if (post?.status !== 'public') throw new Error('Признание недоступно.');
        post.comments++;
      }
      target.status = status;
      target.publishedAt = Date.now();
      persist();
    },
    async hide(id) { state.posts[id].status = 'hidden'; persist(); }
  };
}

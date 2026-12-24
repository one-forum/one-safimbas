import { pageSize, commentPageSize, reviewStatus } from './model.js?v=5';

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

export function createDemo(moderator = false) {
  const initial = {
    posts: structuredClone(examples), reactions: {}, commentVotes: {},
    threads: {'example-1': {
      'reply-1': {author:'Корица', body:'У меня тоже так было. Иногда просто хочется узнать, как человек там.', parentId:'', status:'public', createdAt:now - 20 * 60000},
      'reply-2': {author:'Полночь', body:'Да. Повседневные мелочи почему-то вспоминаются чаще всего.', parentId:'reply-1', status:'public', createdAt:now - 11 * 60000}
    }}
  };
  let state;
  function refresh() {
    try { state = JSON.parse(localStorage.getItem(key)) || structuredClone(initial); }
    catch { state = structuredClone(initial); }
    const records = Object.values(state.posts);
    state.commentVotes ??= {};
    state.lastNumber = records.reduce((last, post) => Math.max(last, post.number || 0), state.lastNumber || 0);
    const legacy = records.filter(post => ['public','hidden'].includes(post.status) && !post.number)
      .sort((a,b) => a.publishedAt - b.publishedAt);
    for (const post of legacy) post.number = ++state.lastNumber;
  }
  refresh();
  const persist = () => localStorage.setItem(key, JSON.stringify(state));
  async function write(operation) {
    const apply = () => {
      refresh();
      const result = operation();
      persist();
      return result;
    };
    return globalThis.navigator?.locks ? navigator.locks.request(key,apply) : apply();
  }
  const rows = entries => Object.entries(entries).map(([id, value]) => row(id,value));
  const row = (id,value) => ({id,...value,example:Object.hasOwn(examples,id)});
  const page = (items, cursor, size) => {
    const offset = cursor || 0;
    return {items:items.slice(offset, offset + size), next:items.length > offset + size ? offset + size : null};
  };
  const mark = id => state.reactions[id] ?? {vote:0};
  return {
    demo:true,
    async isModerator() { return moderator; },
    legacyBookmarks:() => Object.keys(state.reactions).filter(id => state.reactions[id]?.saved),
    async feed(category, cursor) {
      refresh();
      return page(rows(state.posts).filter(post => post.status === 'public' && (!category || post.tags.includes(category)))
        .sort((a,b) => b.publishedAt - a.publishedAt), cursor, pageSize);
    },
    async post(id) {
      refresh();
      return state.posts[id]?.status === 'public' ? row(id,state.posts[id]) : null;
    },
    async numberedPost(number) {
      refresh();
      const match = rows(state.posts).find(post => post.number === number);
      return !match || match.status === 'public' ? match : {number,status:'deleted'};
    },
    async reactions(ids) {
      refresh();
      return new Map(ids.map(id => [id, mark(id)]));
    },
    react:(id, action) => write(() => {
      const post = state.posts[id];
      if (post?.status !== 'public') throw new Error('Признание недоступно.');
      const before = mark(id);
      const after = {...before,vote:before.vote === action ? 0 : action};
      post.score += after.vote - before.vote;
      state.reactions[id] = after;
      return {reaction:after, score:post.score};
    }),
    submitPost:data => write(() => {
      const id = crypto.randomUUID();
      const status = reviewStatus(data.author, data.title, data.body);
      const number = status === 'public' ? ++state.lastNumber : null;
      state.posts[id] = {...data, status, number, publishedAt:number ? Date.now() : null, createdAt:Date.now(), score:0, saves:0, comments:0};
      return {id,status};
    }),
    async comments(id, cursor) {
      refresh();
      const posts = rows(state.threads[id] || {}).filter(item => item.status === 'public')
        .map(item => ({...item,score:item.score ?? 0,vote:state.commentVotes[id]?.[item.id] ?? 0}));
      posts.sort((a,b) => a.createdAt - b.createdAt);
      return page(posts, cursor, commentPageSize);
    },
    reactComment:(postId,commentId,direction) => write(() => {
      const comment = state.threads[postId]?.[commentId];
      if (state.posts[postId]?.status !== 'public' || comment?.status !== 'public') {
        throw new Error('Комментарий недоступен.');
      }
      const votes = state.commentVotes[postId] ??= {};
      const previous = votes[commentId] ?? 0;
      const vote = previous === direction ? 0 : direction;
      comment.score = (comment.score ?? 0) + vote - previous;
      votes[commentId] = vote;
      return {vote,score:comment.score};
    }),
    submitComment:(postId, data) => write(() => {
      const post = state.posts[postId];
      if (post?.status !== 'public') throw new Error('Обсуждение недоступно.');
      const id = crypto.randomUUID();
      const status = reviewStatus(data.author, data.body);
      state.threads[postId] ??= {};
      state.threads[postId][id] = {...data, status, createdAt:Date.now()};
      if (status === 'public') post.comments++;
      return {id,status};
    }),
    async pending() {
      if (!moderator) throw new Error('Доступно только в режиме модерации.');
      refresh();
      const posts = rows(state.posts).filter(item => item.status === 'pending');
      const comments = Object.entries(state.threads).flatMap(([postId, entries]) =>
        rows(entries).filter(item => item.status === 'pending').map(item => ({...item,postId})));
      return [...posts,...comments].sort((a,b) => a.createdAt - b.createdAt);
    },
    moderate:(item, status) => write(() => {
      if (!moderator) throw new Error('Доступно только в режиме модерации.');
      const target = item.postId ? state.threads[item.postId]?.[item.id] : state.posts[item.id];
      if (!target || target.status !== 'pending') throw new Error('Материал уже обработан.');
      if (item.postId && status === 'public') {
        const post = state.posts[item.postId];
        if (post?.status !== 'public') throw new Error('Признание недоступно.');
        post.comments++;
      }
      if (!item.postId && status === 'public') {
        target.number = ++state.lastNumber;
        target.publishedAt = Date.now();
      }
      if (status === 'rejected') {
        if (item.postId) delete state.threads[item.postId][item.id];
        else delete state.posts[item.id];
      } else {
        target.status = status;
      }
    }),
    async deleting() { return []; },
    removePost:id => write(() => {
      if (!moderator) throw new Error('Доступно только в режиме модерации.');
      const post = state.posts[id];
      if (!post || post.status === 'deleted') return;
      if (!post.number) throw new Error('Признание ещё не опубликовано.');
      state.posts[id] = {number:post.number,status:'deleted'};
      delete state.threads[id];
      delete state.reactions[id];
      delete state.commentVotes[id];
    })
  };
}

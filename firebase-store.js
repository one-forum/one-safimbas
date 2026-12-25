import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js';
import {
  getAuth, signInAnonymously, sendSignInLinkToEmail, signInWithEmailLink, isSignInWithEmailLink,
  signOut, connectAuthEmulator
} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js';
import {
  getFirestore, collection, collectionGroup, doc, getDoc, getDocs, setDoc, runTransaction,
  writeBatch, query, where, orderBy, limit, startAfter, serverTimestamp, increment, deleteDoc,
  connectFirestoreEmulator
} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js';
import { pageSize, commentPageSize, reviewStatus } from './model.js?v=5';

export async function createFirebase(config, emulator = false) {
  const app = initializeApp(config);
  const auth = getAuth(app);
  const db = getFirestore(app);
  if (emulator) {
    connectAuthEmulator(auth, 'http://127.0.0.1:9099', {disableWarnings:true});
    connectFirestoreEmulator(db, '127.0.0.1', 8080);
  }
  await auth.authStateReady();

  const posts = collection(db, 'posts');
  const postRef = id => doc(posts,id);
  const sequenceRef = doc(db,'forum','postSequence');
  const numberRef = number => doc(db,'postNumbers',String(number));
  const thread = id => collection(postRef(id),'thread');
  const reactionList = uid => collection(db,'users',uid,'reactions');
  const reactionRef = (uid,id) => doc(reactionList(uid),id);
  const commentVoteRef = (uid,postId,commentId) => doc(db,'users',uid,'commentVotes',postId,'items',commentId);
  const ownerRef = doc(db,'forumAccess','owner');
  const emptyReaction = {vote:0,saved:false};
  const asRow = snapshot => ({id:snapshot.id,...snapshot.data()});
  const account = () => auth.currentUser?.isAnonymous === false ? auth.currentUser : null;
  let guestRequest;
  async function writer() {
    if (auth.currentUser) return auth.currentUser;
    guestRequest ??= signInAnonymously(auth).finally(() => { guestRequest = null; });
    return (await guestRequest).user;
  }
  async function page(base, filters, order, cursor, size) {
    const constraints = [...filters,order];
    if (cursor) constraints.push(startAfter(cursor));
    const snapshot = await getDocs(query(base,...constraints,limit(size)));
    return {docs:snapshot.docs, next:snapshot.size === size ? snapshot.docs.at(-1) : null};
  }
  async function loadPost(id) {
    const snapshot = await getDoc(postRef(id));
    return snapshot.exists() && snapshot.data().status === 'public' ? asRow(snapshot) : null;
  }
  async function allocateNumber(transaction,postId) {
    const sequence = await transaction.get(sequenceRef);
    const number = (sequence.data()?.lastNumber ?? 0) + 1;
    if (!Number.isSafeInteger(number)) throw new Error('Достигнут предел номеров.');
    transaction.set(sequenceRef,{lastNumber:number,lastPostId:postId});
    transaction.set(numberRef(number),{postId,number});
    return number;
  }
  function addCommentCount(batch, postId, commentId) {
    batch.update(postRef(postId), {comments:increment(1),lastCommentId:commentId});
  }

  return {
    demo:false,
    isOwnerEmailLink:href => isSignInWithEmailLink(auth,href),
    async isModerator() {
      return !!account() && (await getDoc(ownerRef)).exists();
    },
    sendOwnerLink:(email,url) => sendSignInLinkToEmail(auth,email,{url,handleCodeInApp:true}),
    finishOwnerLogin:(email,href) => signInWithEmailLink(auth,email,href),
    logout:() => signOut(auth),
    async feed(category,cursor) {
      const filters = [where('status','==','public')];
      if (category) filters.push(where('tags','array-contains',category));
      const {docs,next} = await page(posts,filters,orderBy('publishedAt','desc'),cursor,pageSize);
      return {items:docs.map(asRow),next};
    },
    post:loadPost,
    async numberedPost(number) {
      const link = await getDoc(numberRef(number));
      if (!link.exists()) return null;
      const snapshot = await getDoc(postRef(link.data().postId));
      if (snapshot.data()?.status === 'public') return asRow(snapshot);
      return {number,status:'deleted'};
    },
    async reactions(ids) {
      const uid = auth.currentUser?.uid;
      if (!uid) return new Map();
      return new Map(await Promise.all(ids.map(async id => {
        const snapshot = await getDoc(reactionRef(uid,id));
        return [id,snapshot.data() ?? emptyReaction];
      })));
    },
    async react(id,action) {
      const user = await writer();
      return runTransaction(db,async transaction => {
        const reference = reactionRef(user.uid,id);
        const post = await transaction.get(postRef(id));
        const reaction = await transaction.get(reference);
        if (!post.exists() || post.data().status !== 'public') throw new Error('Признание недоступно.');
        const before = reaction.data() ?? emptyReaction;
        const after = {...before,vote:before.vote === action ? 0 : action};
        const score = post.data().score + after.vote - before.vote;
        transaction.set(reference,after);
        transaction.update(postRef(id),{score});
        return {reaction:after,score};
      });
    },
    async submitPost(data) {
      await writer();
      const status = reviewStatus(data.author,data.title,data.body);
      const reference = doc(posts);
      const record = {...data,status,createdAt:serverTimestamp(),publishedAt:null,number:null,
        score:0,saves:0,comments:0,lastCommentId:''};
      if (status === 'pending') await setDoc(reference,record);
      else await runTransaction(db,async transaction => {
        const number = await allocateNumber(transaction,reference.id);
        transaction.set(reference,{...record,number,publishedAt:serverTimestamp()});
      });
      return {id:reference.id,status};
    },
    async comments(postId,cursor) {
      const {docs,next} = await page(thread(postId),[where('status','==','public')],
        orderBy('createdAt'),cursor,commentPageSize);
      const uid = auth.currentUser?.uid;
      const items = await Promise.all(docs.map(async entry => {
        const vote = uid ? (await getDoc(commentVoteRef(uid,postId,entry.id))).data()?.vote : 0;
        return {...asRow(entry),vote:vote ?? 0};
      }));
      return {items,next};
    },
    async reactComment(postId,commentId,direction) {
      const {uid} = await writer();
      const reference = doc(thread(postId),commentId);
      const voteRef = commentVoteRef(uid,postId,commentId);
      return runTransaction(db,async transaction => {
        const comment = await transaction.get(reference);
        const previousVote = await transaction.get(voteRef);
        if (comment.data()?.status !== 'public') throw new Error('Комментарий недоступен.');
        const before = previousVote.data()?.vote ?? 0;
        const vote = before === direction ? 0 : direction;
        const score = (comment.data().score ?? 0) + vote - before;
        transaction.set(voteRef,{vote});
        transaction.update(reference,{score});
        return {vote,score};
      });
    },
    async submitComment(postId,data) {
      await writer();
      const status = reviewStatus(data.author,data.body);
      const reference = doc(thread(postId));
      const batch = writeBatch(db);
      batch.set(reference,{...data,status,score:0,createdAt:serverTimestamp()});
      if (status === 'public') addCommentCount(batch,postId,reference.id);
      await batch.commit();
      return {id:reference.id,status};
    },
    async pending() {
      const filter = [where('status','==','pending')];
      const order = orderBy('createdAt');
      const [postPage,commentPage] = await Promise.all([
        page(posts,filter,order,null,30),
        page(collectionGroup(db,'thread'),filter,order,null,30)
      ]);
      const comments = await Promise.all(commentPage.docs.map(async entry => {
        const parent = await getDoc(entry.ref.parent.parent);
        return parent.data()?.status === 'public' ? {...asRow(entry),postId:parent.id} : null;
      }));
      return [...postPage.docs.map(asRow),...comments.filter(Boolean)].sort((a,b) => a.createdAt.toMillis() - b.createdAt.toMillis());
    },
    async moderate(item,status) {
      const reference = item.postId ? doc(thread(item.postId),item.id) : postRef(item.id);
      if (status === 'rejected') return deleteDoc(reference);
      await runTransaction(db,async transaction => {
        const snapshot = await transaction.get(reference);
        if (snapshot.data()?.status !== 'pending') throw new Error('Материал уже обработан.');
        const patch = {status};
        if (!item.postId && status === 'public') {
          patch.number = await allocateNumber(transaction,item.id);
          patch.publishedAt = serverTimestamp();
        }
        if (item.postId && status === 'public') addCommentCount(transaction,item.postId,item.id);
        transaction.update(reference,patch);
      });
    },
    async deleting() {
      const snapshot = await getDocs(query(posts,where('status','==','deleting'),limit(30)));
      return snapshot.docs.map(asRow);
    },
    async removePost(id) {
      const reference = postRef(id);
      const deleting = await runTransaction(db,async transaction => {
        const snapshot = await transaction.get(reference);
        const post = snapshot.data();
        if (!post || post.status === 'deleted') return false;
        if (post.status === 'public') {
          transaction.set(reference,{status:'deleting',number:post.number ?? null,deletedAt:serverTimestamp()});
        } else if (post.status !== 'deleting') {
          throw new Error('Признание недоступно.');
        }
        return true;
      });
      if (!deleting) return;
      while (true) {
        const comments = await getDocs(query(thread(id),limit(8)));
        if (comments.empty) break;
        const batch = writeBatch(db);
        for (const comment of comments.docs) batch.delete(comment.ref);
        await batch.commit();
      }
      await runTransaction(db,async transaction => {
        const snapshot = await transaction.get(reference);
        if (snapshot.data()?.status === 'deleting') transaction.update(reference,{status:'deleted'});
      });
    }
  };
}

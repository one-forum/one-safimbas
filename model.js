export const categories = {
  shame: ['Стыд', '◈'], desire: ['Желания', '♡'], hate: ['Ненависть', '✷'],
  anger: ['Злость', 'ϟ'], love: ['Любовь', '♥'], fear: ['Страх', '◐'],
  loneliness: ['Одиночество', '☾'], guilt: ['Вина', '◇'], joy: ['Радость', '✦'],
  other: ['Другое', '⋯']
};

const directReview = /(?:убью тебя|убь[её]м тебя|найду и убью|слить адрес|слив персональных данных|травить до смерти)/isu;
const armyTopic = /(?:армия|армию|армии|войска|вооруж[её]нн[а-яё]*\s+сил[а-яё]*|вс\s+рф|военнослужащ)/isu;
const armyContext = /(?:дискредитир|призыв[а-яё]*\s+к\s+насилию|напад[а-яё]*\s+на|призыва[а-яё]*\s+убивать|фейк[а-яё]*\s+про)/isu;

export function reviewStatus(...fields) {
  return fields.some(field => directReview.test(field)) ||
    (fields.some(field => armyTopic.test(field)) && fields.some(field => armyContext.test(field)))
    ? 'pending' : 'public';
}

export const pageSize = 12;
export const commentPageSize = 30;

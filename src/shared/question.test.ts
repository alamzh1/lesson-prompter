import { describe, expect, it } from 'vitest';
import { isIncompleteUtterance, isInterviewQuestion, looksLikeQuestion, normalizeQuestion } from './question';

describe('looksLikeQuestion — режим урока', () => {
  it('прежнее правило: знак вопроса или вопросительное слово в начале', () => {
    expect(looksLikeQuestion('Сколько будет два плюс два?')).toBe(true);
    expect(looksLikeQuestion('почему дробь не сокращается')).toBe(true);
    expect(looksLikeQuestion('Понятно, спасибо.')).toBe(false);
    expect(looksLikeQuestion('Я понял, спасибо большое.')).toBe(false);
  });

  it('G02: частицы «а, и, ну, так, хорошо, скажите» перед вопросительным словом', () => {
    expect(looksLikeQuestion('а почему дробь не сокращается')).toBe(true);
    expect(looksLikeQuestion('И что тогда будет')).toBe(true);
    expect(looksLikeQuestion('ну как это решать')).toBe(true);
    expect(looksLikeQuestion('Так, где здесь ошибка')).toBe(true);
    expect(looksLikeQuestion('хорошо а сколько ещё задач')).toBe(true);
    expect(looksLikeQuestion('скажите почему так')).toBe(true);
  });

  it('G02: просьбы «расскажи(те), объясни(те)»', () => {
    expect(looksLikeQuestion('расскажите про дроби')).toBe(true);
    expect(looksLikeQuestion('Объясни ещё раз')).toBe(true);
    expect(looksLikeQuestion('а объясните последний шаг')).toBe(true);
  });

  it('частица без вопроса — не вопрос', () => {
    expect(looksLikeQuestion('ну понятно')).toBe(false);
    expect(looksLikeQuestion('а я понял')).toBe(false);
    expect(looksLikeQuestion('хорошо')).toBe(false);
  });

  it('союз «так как» и «ну что ж», «ну что, начнём» — не вопрос ученика', () => {
    expect(looksLikeQuestion('так как знаменатель общий, складываем числители')).toBe(false);
    expect(looksLikeQuestion('а так как тут минус, знак меняется')).toBe(false);
    expect(looksLikeQuestion('ну что ж')).toBe(false);
    expect(looksLikeQuestion('ну что, начнём')).toBe(false);
    expect(looksLikeQuestion('ну что начнем')).toBe(false);
    // Вопрос с «так, как…» и «ну что…» остаётся вопросом.
    expect(looksLikeQuestion('так, как это решать')).toBe(true);
    expect(looksLikeQuestion('ну что тут не так')).toBe(true);
  });
});

describe('isInterviewQuestion', () => {
  it('вопросы HR без знаков: императивы, частицы, вопросительные слова', () => {
    expect(isInterviewQuestion('расскажите как вы согласовывали приоритеты в деруфе')).toBe(true);
    expect(isInterviewQuestion('а как вы решали конфликты в команде')).toBe(true);
    expect(isInterviewQuestion('опишите ваш самый сложный проект')).toBe(true);
    expect(isInterviewQuestion('почему вы ушли')).toBe(true);
    expect(isInterviewQuestion('Приведите пример неудачи')).toBe(true);
    expect(isInterviewQuestion('поделитесь опытом работы с командой')).toBe(true);
    expect(isInterviewQuestion('представьтесь пожалуйста')).toBe(true);
  });

  it('знак вопроса в конце — вопрос', () => {
    expect(isInterviewQuestion('Вы работали с Kafka?')).toBe(true);
  });

  it('вопрос после вежливых слов и с «ли»', () => {
    expect(isInterviewQuestion('спасибо понятно а какие задачи были на последнем месте')).toBe(true);
    expect(isInterviewQuestion('хорошо были ли у вас конфликты с руководителем')).toBe(true);
    expect(isInterviewQuestion('в каком году вы закончили университет')).toBe(true);
  });

  it('английские аналоги', () => {
    expect(isInterviewQuestion('tell me about yourself')).toBe(true);
    expect(isInterviewQuestion('so why did you leave your last job')).toBe(true);
    expect(isInterviewQuestion('describe a difficult situation')).toBe(true);
  });

  it('не вопрос: благодарность, утверждения', () => {
    expect(isInterviewQuestion('спасибо понятно')).toBe(false);
    expect(isInterviewQuestion('хорошо отлично')).toBe(false);
    expect(isInterviewQuestion('мы ищем человека в команду платформы')).toBe(false);
    expect(isInterviewQuestion('')).toBe(false);
  });

  it('вопрос или просьба HR в хвосте реплики, после приветствия', () => {
    expect(isInterviewQuestion('здравствуйте меня зовут анна расскажите о себе')).toBe(true);
    expect(isInterviewQuestion('давайте начнём почему вы ушли')).toBe(true);
    expect(isInterviewQuestion('мы посмотрели ваше резюме какие задачи вы решали в деруфе')).toBe(true);
    expect(isInterviewQuestion('у нас команда из десяти человек как вы относитесь к переработкам')).toBe(true);
    expect(isInterviewQuestion('отлично теперь о деньгах сколько вы хотите получать')).toBe(true);
  });

  it('союзы «что, как, когда» внутри утверждения вопроса не делают', () => {
    expect(isInterviewQuestion('я понял что вы работали в деруфе')).toBe(false);
    expect(isInterviewQuestion('мы созвонимся когда будет решение')).toBe(false);
    expect(isInterviewQuestion('вы работали как аналитик')).toBe(false);
    expect(isInterviewQuestion('my name is anna and i lead the team')).toBe(false);
  });

  it('«ну что ж» и «так как» в начале — не вопрос', () => {
    expect(isInterviewQuestion('ну что ж давайте начнём')).toBe(false);
    expect(isInterviewQuestion('так как у нас мало времени давайте коротко')).toBe(false);
  });
});

describe('isIncompleteUtterance', () => {
  it('оборвано на вопросительном слове, союзе, предлоге или местоимении после него', () => {
    expect(isIncompleteUtterance('расскажите как вы')).toBe(true);
    expect(isIncompleteUtterance('и в каком')).toBe(true);
    expect(isIncompleteUtterance('расскажите о проекте и')).toBe(true);
    expect(isIncompleteUtterance('как вы работали с')).toBe(true);
  });

  it('короче трёх слов без «?» и без просьбы HR — неполная', () => {
    expect(isIncompleteUtterance('почему')).toBe(true);
    expect(isIncompleteUtterance('а вы')).toBe(true);
    expect(isIncompleteUtterance('спасибо')).toBe(true);
  });

  it('короткий вопрос со знаком или просьбой HR — полный', () => {
    expect(isIncompleteUtterance('Почему?')).toBe(false);
    expect(isIncompleteUtterance('А вы?')).toBe(false);
    expect(isIncompleteUtterance('Представьтесь, пожалуйста')).toBe(false);
    expect(isIncompleteUtterance('расскажите подробнее')).toBe(false);
    expect(isIncompleteUtterance('расскажите про')).toBe(true);
    expect(isInterviewQuestion('Почему?') && !isIncompleteUtterance('Почему?')).toBe(true);
    expect(isInterviewQuestion('А вы?') && !isIncompleteUtterance('А вы?')).toBe(true);
    expect(isInterviewQuestion('Представьтесь, пожалуйста') && !isIncompleteUtterance('Представьтесь, пожалуйста')).toBe(true);
  });

  it('местоимение и «тоже» в конце — реплика полная; «вопросительное слово + местоимение» — нет', () => {
    expect(isIncompleteUtterance('вы работали с kafka тоже')).toBe(false);
    expect(isIncompleteUtterance('чем занимались вы')).toBe(false);
    expect(isIncompleteUtterance('а какой стек был у вас')).toBe(false);
    expect(isIncompleteUtterance('расскажите почему вы')).toBe(true);
    expect(isIncompleteUtterance('интересно а что вы')).toBe(true);
  });

  it('законченный вопрос — полный, знаки и регистр не мешают', () => {
    expect(isIncompleteUtterance('Почему вы ушли из компании?')).toBe(false);
    expect(isIncompleteUtterance('расскажите как вы согласовывали приоритеты в деруфе')).toBe(false);
  });
});

describe('normalizeQuestion', () => {
  it('нижний регистр, без знаков и лишних пробелов', () => {
    expect(normalizeQuestion('  Почему,  вы ушли?! ')).toBe('почему вы ушли');
    expect(normalizeQuestion('Почему вы ушли')).toBe(normalizeQuestion('почему вы ушли?'));
  });
});

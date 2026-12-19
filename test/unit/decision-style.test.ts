import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  ASK_STYLE_NONE,
  DECISION_STYLE_ASK_TIMEOUT_MS,
  DECISION_STYLE_CATEGORIES,
  DECISION_STYLE_ID,
  askStyleFromCategories,
  decisionStyleQuestion,
  decisionStyleText,
  decisionStyleUnanswered,
  styleFromAskStyle,
  styleFromFirstAsk,
} from "../../src/core/decision-style.ts";

/** Both decisionStyleText branches must be English: no Han chars, no CJK punctuation. */
const CJK = /[\u3000-\u303f\u4e00-\u9fff]/;

describe("decision-style constants", () => {
  test("ids and encoding constants are stable", () => {
    assert.equal(DECISION_STYLE_ID, "decision-style");
    assert.equal(ASK_STYLE_NONE, "none");
    assert.equal(DECISION_STYLE_ASK_TIMEOUT_MS, 5 * 60 * 1000);
  });

  test("categories are the three fixed English labels", () => {
    assert.deepEqual([...DECISION_STYLE_CATEGORIES], [
      "Technical decisions",
      "Security decisions",
      "Scope changes",
    ]);
  });
});

describe("decisionStyleQuestion", () => {
  test("is a multi-select panel with exactly the three fixed options", () => {
    const question = decisionStyleQuestion();
    assert.equal(question.multiSelect, true);
    assert.equal(question.id, DECISION_STYLE_ID);
    assert.equal(question.options.length, DECISION_STYLE_CATEGORIES.length);
    assert.deepEqual(
      question.options.map((option) => option.label),
      [...DECISION_STYLE_CATEGORIES],
    );
    for (const option of question.options) {
      assert.notEqual(option.description, "");
    }
  });

  test("prompt text is English", () => {
    const question = decisionStyleQuestion();
    assert.match(question.question, /\?/);
    assert.equal(CJK.test(question.question), false);
    assert.equal(CJK.test(question.header), false);
  });
});

describe("styleFromAskStyle", () => {
  test("empty / whitespace / undefined / non-string means NOT configured", () => {
    assert.equal(styleFromAskStyle(""), undefined);
    assert.equal(styleFromAskStyle("   "), undefined);
    assert.equal(styleFromAskStyle("\n\t"), undefined);
    assert.equal(styleFromAskStyle(undefined), undefined);
    assert.equal(styleFromAskStyle(null as unknown as string | undefined), undefined);
    assert.equal(styleFromAskStyle(42 as unknown as string | undefined), undefined);
  });

  test("none is case-insensitive and folds to an explicit answered check-nothing", () => {
    const expected = { asked: true, answered: true, categories: [] };
    assert.deepEqual(styleFromAskStyle("none"), expected);
    assert.deepEqual(styleFromAskStyle("NONE"), expected);
    assert.deepEqual(styleFromAskStyle(" None "), expected);
  });

  test("a single category is parsed as answered with that category", () => {
    assert.deepEqual(styleFromAskStyle("Security decisions"), {
      asked: true,
      answered: true,
      categories: ["Security decisions"],
    });
    assert.deepEqual(styleFromAskStyle("  Scope changes  "), {
      asked: true,
      answered: true,
      categories: ["Scope changes"],
    });
  });

  test("all separators split, entries are trimmed, empties dropped", () => {
    assert.deepEqual(styleFromAskStyle("a、b, c，d；e;f\n g"), {
      asked: true,
      answered: true,
      categories: ["a", "b", "c", "d", "e", "f", "g"],
    });
  });

  test("duplicates collapse keeping first-seen order", () => {
    assert.deepEqual(styleFromAskStyle("X、Y、X , Y、Z"), {
      asked: true,
      answered: true,
      categories: ["X", "Y", "Z"],
    });
  });

  test("a non-empty value that splits to nothing is still an explicit answered empty", () => {
    assert.deepEqual(styleFromAskStyle("，，"), {
      asked: true,
      answered: true,
      categories: [],
    });
  });
});

describe("askStyleFromCategories", () => {
  test("empty list encodes as none, never as the unconfigured empty string", () => {
    assert.equal(askStyleFromCategories([]), "none");
    assert.equal(askStyleFromCategories(["", "   "]), "none");
  });

  test("categories join with the canonical separator", () => {
    assert.equal(
      askStyleFromCategories(["Technical decisions", "Scope changes"]),
      "Technical decisions、Scope changes",
    );
  });

  test("entries are trimmed, empties dropped, duplicates collapse", () => {
    assert.equal(askStyleFromCategories([" X ", "", "X", "Y"]), "X、Y");
  });

  test("round-trips through styleFromAskStyle", () => {
    const parsed = styleFromAskStyle("a、 b ,c");
    assert.ok(parsed !== undefined);
    assert.equal(askStyleFromCategories(parsed.categories), "a、b、c");
  });
});

describe("styleFromFirstAsk", () => {
  test("no answer at all folds to undefined", () => {
    assert.equal(styleFromFirstAsk(undefined), undefined);
    assert.equal(styleFromFirstAsk(null), undefined);
    assert.equal(styleFromFirstAsk("x"), undefined);
    assert.equal(styleFromFirstAsk(42), undefined);
  });

  test("batch array: the decision-style entry folds selected labels", () => {
    const answers = [
      { id: "other-question", selected: ["nope"] },
      { id: DECISION_STYLE_ID, selected: ["Technical decisions", " Scope changes "], custom: "" },
    ];
    assert.deepEqual(styleFromFirstAsk(answers), {
      asked: true,
      answered: true,
      categories: ["Technical decisions", "Scope changes"],
    });
  });

  test("batch array: explicit empty selection is an answered check-nothing", () => {
    assert.deepEqual(styleFromFirstAsk([{ id: DECISION_STYLE_ID, selected: [], custom: "" }]), {
      asked: true,
      answered: true,
      categories: [],
    });
  });

  test("batch array: non-string selected labels are dropped", () => {
    const answers = [{ id: DECISION_STYLE_ID, selected: ["X", 7, null, "X", "  "], custom: "" }];
    assert.deepEqual(styleFromFirstAsk(answers), {
      asked: true,
      answered: true,
      categories: ["X"],
    });
  });

  test("batch array: custom free text splits on the same separators and merges with selection", () => {
    const answers = [{ id: DECISION_STYLE_ID, selected: ["X"], custom: "Y、Z,  X ； W\n\nV" }];
    assert.deepEqual(styleFromFirstAsk(answers), {
      asked: true,
      answered: true,
      categories: ["X", "Y", "Z", "W", "V"],
    });
  });

  test("batch array: a real batch without the decision-style entry is the answered skip path", () => {
    assert.deepEqual(styleFromFirstAsk([{ id: "other-question", selected: ["a"] }]), {
      asked: true,
      answered: true,
      categories: [],
    });
    assert.deepEqual(styleFromFirstAsk([]), { asked: true, answered: true, categories: [] });
    assert.deepEqual(styleFromFirstAsk([null, 5, "x"]), {
      asked: true,
      answered: true,
      categories: [],
    });
  });

  test("ask helper record keyed by question id folds the decision-style entry", () => {
    const answers = {
      "decision-style": { selected: ["Security decisions"], custom: "" },
      "other-question": { selected: ["noise"], custom: "" },
    };
    assert.deepEqual(styleFromFirstAsk(answers), {
      asked: true,
      answered: true,
      categories: ["Security decisions"],
    });
  });

  test("ask helper record: non-string custom is ignored", () => {
    const answers = { [DECISION_STYLE_ID]: { selected: ["X"], custom: 42 } };
    assert.deepEqual(styleFromFirstAsk(answers), {
      asked: true,
      answered: true,
      categories: ["X"],
    });
  });

  test("a single answer entry object folds directly", () => {
    assert.deepEqual(styleFromFirstAsk({ selected: ["Scope changes"], custom: "Extra" }), {
      asked: true,
      answered: true,
      categories: ["Scope changes", "Extra"],
    });
  });
});

describe("decisionStyleUnanswered", () => {
  test("is the asked-but-not-answered degrade", () => {
    assert.deepEqual(decisionStyleUnanswered(), {
      asked: true,
      answered: false,
      categories: [],
    });
    const style = decisionStyleUnanswered();
    assert.notDeepEqual(style, { asked: true, answered: true, categories: [] });
  });
});

describe("decisionStyleText", () => {
  test("no style yet renders empty so the prompt section stays free", () => {
    assert.equal(decisionStyleText(undefined), "");
  });

  test("unanswered branch is English and forbids ask_user_question", () => {
    const text = decisionStyleText(decisionStyleUnanswered());
    assert.notEqual(text, "");
    assert.equal(CJK.test(text), false);
    assert.match(text, /ask_user_question/);
    assert.match(text, /no response/i);
  });

  test("answered-empty branch is English and forbids ask_user_question", () => {
    const text = decisionStyleText({ asked: true, answered: true, categories: [] });
    assert.equal(CJK.test(text), false);
    assert.match(text, /ask_user_question/);
    assert.match(text, /checked no categories/i);
  });

  test("categories branch is English, lists the categories and mandates the ask", () => {
    const text = decisionStyleText({
      asked: true,
      answered: true,
      categories: ["Technical decisions", "Scope changes"],
    });
    assert.equal(CJK.test(text), false);
    assert.match(text, /ask_user_question/);
    assert.ok(text.includes("Technical decisions"));
    assert.ok(text.includes("Scope changes"));
    assert.match(text, /sign-off/);
  });

  test("the two no-category degrades render differently", () => {
    const unanswered = decisionStyleText(decisionStyleUnanswered());
    const checkedNothing = decisionStyleText({ asked: true, answered: true, categories: [] });
    assert.notEqual(unanswered, checkedNothing);
  });
});

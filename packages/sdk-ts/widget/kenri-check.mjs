import { loadWasmEngine } from "./wasm-loader.mjs";

import {
  collectAnswers,
  evaluateLocal,
  getCurrencyDecimals,
  isExpired,
  localDate,
  validateConfig,
  outcomeLabels,
  resultLabels,
} from "./checker-core.mjs";
function element(tag, text, attributes = {}) {
  const node = document.createElement(tag);

  if (text !== undefined && text !== null) {
    node.textContent = String(text);
  }

  for (const [name, value] of Object.entries(attributes)) {
    if (value !== undefined && value !== null) {
      node.setAttribute(name, String(value));
    }
  }

  return node;
}
const styles = `
  :host {
    display: block;
    color: #17251f;
    font-family: system-ui, sans-serif;
    line-height: 1.5;
  }

  * {
    box-sizing: border-box;
  }

  .panel {
    border: 1px solid #d1d5db;
    border-radius: 12px;
    padding: 20px;
    background: #ffffff;
  }

  h2, h3, p {
    margin-top: 0;
  }

  .privacy {
    font-size: 14px;
    color: #365849;
  }

  .question {
    display: block;
    margin: 18px 0;
    padding: 0;
    border: 0;
  }

  .question-title {
    font-weight: 600;
    margin-bottom: 6px;
  }

  .hint {
    display: block;
    font-size: 13px;
    color: #4b5563;
    margin-bottom: 8px;
  }

  input[type="number"],
  input[type="date"] {
    display: block;
    width: 100%;
    padding: 10px;
    border: 1px solid #9ca3af;
    border-radius: 6px;
    font: inherit;
  }

  .options {
    display: flex;
    flex-wrap: wrap;
    gap: 16px;
  }

  .options label {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    cursor: pointer;
  }

  button {
    border: 1px solid #24533f;
    border-radius: 6px;
    padding: 10px 16px;
    font: inherit;
    cursor: pointer;
  }

  button[type="submit"] {
    background: #24533f;
    color: #ffffff;
  }

  button[type="reset"],
  button[type="button"] {
    background: #ffffff;
    color: #24533f;
  }

  button:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }

  button:focus-visible,
  input:focus-visible,
  h2:focus-visible {
    outline: 3px solid #2563eb;
    outline-offset: 3px;
  }

  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    margin-top: 16px;
  }

  .status {
    margin-top: 12px;
    font-size: 14px;
  }

  .result {
    margin-top: 20px;
    padding: 16px;
    border: 1px solid #d1d5db;
    border-radius: 8px;
  }

  .result[data-outcome="eligible"] {
    border-color: #15803d;
  }

  .result[data-outcome="ineligible"] {
    border-color: #b91c1c;
  }

  .result[data-outcome="needs_info"] {
    border-color: #a16207;
  }

  .error {
    color: #991b1b;
  }

  .draft {
    font-size: 14px;
    font-weight: 600;
    color: #92400e;
  }

  progress {
    width: 100%;
  }

  @media (max-width: 480px) {
    .panel {
      padding: 14px;
    }

    .actions button {
      width: 100%;
    }
  }
`;
export class KenriCheck extends HTMLElement {
  #config = null;
  #engine = null;
  #revision = 0;

  constructor() {
    super();

    this.attachShadow({
      mode: "open",
    });
  }

  set config(value) {
    this.#revision++;
    this.#engine = null;
    this.#config = null;

    try {
      // Keep an independent copy of the supplied payload.
      this.#config = validateConfig(
        structuredClone(value),
      );

      if (this.isConnected) {
        void this.initialize();
      }
    } catch {
      this.showMessage(
        "Invalid eligibility checker configuration.",
        true,
      );
    }
  }

  get config() {
    return this.#config
      ? structuredClone(this.#config)
      : null;
  }

  connectedCallback() {
    // Support configuration supplied before the element is upgraded.
    if (Object.hasOwn(this, "config")) {
      const value = this.config;
      delete this.config;
      this.config = value;
      return;
    }

    if (this.#config) {
      void this.initialize();
    } else {
      this.showMessage(
        "Waiting for eligibility checker configuration.",
      );
    }
  }

  disconnectedCallback() {
    this.#revision++;
    this.#engine = null;

    // Remove form values and decisions when detached.
    this.shadowRoot.replaceChildren();
  }
    async initialize() {
    const revision = ++this.#revision;

    this.showMessage(
      "Loading the eligibility checker...",
    );

    try {
      if (
  isExpired(
    this.#config.rulepack_spec,
    localDate(),
    this.#config.review_due,
  )
) {
        this.showMessage(
          "This check is due for review. Use the official guidance for current conditions.",
          true,
        );

        return;
      }

      const engine = await loadWasmEngine();

      if (
        revision !== this.#revision ||
        !this.isConnected
      ) {
        return;
      }

      this.#engine = engine;

      this.render();

    } catch {
      if (
        revision !== this.#revision ||
        !this.isConnected
      ) {
        return;
      }

      this.showMessage(
        "The eligibility checker could not load.",
        true,
        true,
      );
    }
  }

  showMessage(message, error = false, retry = false) {
    const style = element("style", styles);

    const panel = element("section", null, {
      class: "panel",
    });

    const heading = element(
      "h2",
      "Eligibility checker",
    );

    const status = element("p", message, {
      class: error ? "error" : "status",
      role: error ? "alert" : "status",
    });

    panel.append(heading, status);

    if (retry) {
      const button = element(
        "button",
        "Retry loading",
        { type: "button" },
      );

      button.addEventListener("click", () => {
        if (this.#config) {
          void this.initialize();
        }
      });

      panel.append(button);
    }

    this.shadowRoot.replaceChildren(
      style,
      panel,
    );
  }
    renderQuestion(input, question, index) {
    const hintId = `question-hint-${index}`;
    const inputId = `question-input-${index}`;
        if (input.type === "date") {
  const group = element("div", null, {
    class: "question",
  });

  const label = element(
    "label",
    question.label,
    {
      for: inputId,
      class: "question-title",
    },
  );

  const field = element("input", null, {
    id: inputId,
    name: input.id,
    type: "date",
    autocomplete: "off",
    "aria-describedby": question.hint
      ? hintId
      : undefined,
  });

  group.append(label);

  if (question.hint) {
    group.append(
      element("small", question.hint, {
        id: hintId,
        class: "hint",
      }),
    );
  }

  group.append(field);

  return group;
}
   if (input.type === "int" || input.type === "money") {
      const decimals =
        input.type === "money" ? getCurrencyDecimals(input.currency) : null;
      const step =
        decimals === 3 ? "0.001" : decimals === 2 ? "0.01" : "1";
      const inputmode =
        decimals !== null && decimals > 0 ? "decimal" : "numeric";
      const labelText =
        input.type === "money" && input.currency
          ? `${question.label} (${String(input.currency).trim().toUpperCase()})`
          : question.label;

      const group = element("div", null, {
        class: "question",
      });

      const label = element(
        "label",
        labelText,
        {
          for: inputId,
          class: "question-title",
        },
      );

      const field = element("input", null, {
        id: inputId,
        name: input.id,
        type: "number",
        step,
        inputmode,
        autocomplete: "off",
        placeholder: input.type === "money" ? "Enter amount" : "Enter number",
        min: question.min,
        max: question.max,
        "aria-describedby": question.hint
          ? hintId
          : undefined,
      });

      group.append(label);

      if (question.hint) {
        group.append(
          element("small", question.hint, {
            id: hintId,
            class: "hint",
          }),
        );
      }

      group.append(field);

      return group;
    }

    const fieldset = element("fieldset", null, {
      class: "question",
      "aria-describedby": question.hint
        ? hintId
        : undefined,
    });

    fieldset.append(
      element("legend", question.label, {
        class: "question-title",
      }),
    );

    if (question.hint) {
      fieldset.append(
        element("small", question.hint, {
          id: hintId,
          class: "hint",
        }),
      );
    }

    const options = element("div", null, {
      class: "options",
    });

    for (const [value, label] of [
      ["yes", "Yes"],
      ["no", "No"],
      ["", "Not sure"],
    ]) {
      const option = element("label");

      const radio = element("input", null, {
        type: "radio",
        name: input.id,
        value,
        autocomplete: "off",
      });

      option.append(
        radio,
        element("span", label),
      );

      options.append(option);
    }

    fieldset.append(options);

    return fieldset;
  }
    render() {
    const config = this.#config;
    const rulepack = config.rulepack_spec;

    const style = element("style", styles);

    const panel = element("section", null, {
      class: "panel",
    });

    panel.append(
      element("h2", "Check your circumstances"),
      element(
        "p",
        "Answers stay in this browser. No answers are sent to a server by this widget.",
        { class: "privacy" },
      ),
    );

    if (rulepack.status === "draft") {
      panel.append(
        element("p", "Draft check", {
          class: "draft",
        }),
      );
    }

    const form = element("form", null, {
      autocomplete: "off",
    });

    const progressLabel = element(
      "label",
      `0 of ${rulepack.inputs.length} answered`,
      { for: "answer-progress" },
    );

    const progress = element("progress", null, {
      id: "answer-progress",
      max: Math.max(1, rulepack.inputs.length),
      value: "0",
    });

    form.append(progressLabel, progress);

    rulepack.inputs.forEach((input, index) => {
      form.append(
        this.renderQuestion(
          input,
          config.questions_spec[input.id],
          index,
        ),
      );
    });

    form.append(
      element(
        "p",
        "You can leave any answer blank.",
        { class: "hint" },
      ),
    );

    const actions = element("div", null, {
      class: "actions",
    });

    actions.append(
      element("button", "Check eligibility", {
        type: "submit",
      }),
      element("button", "Clear answers", {
        type: "reset",
      }),
    );

    const status = element("p", null, {
      role: "status",
      class: "status",
    });

    const result = element("section", null, {
      "aria-live": "polite",
      "aria-atomic": "true",
    });

    form.append(actions, status);

    const updateProgress = () => {
      const data = new FormData(form);

      const answered = rulepack.inputs.filter(
        ({ id }) => {
          const value = data.get(id);

          return (
            typeof value === "string" &&
            value !== ""
          );
        },
      ).length;

      progress.value = answered;

      progressLabel.textContent =
        `${answered} of ${rulepack.inputs.length} answered`;
    };

    form.addEventListener("input", () => {
      result.replaceChildren();

      status.textContent = "";
      updateProgress();
    });

    form.addEventListener("reset", () => {
      result.replaceChildren();

      status.textContent = "";

      progress.value = 0;

      progressLabel.textContent =
        `0 of ${rulepack.inputs.length} answered`;
    });

    form.addEventListener("submit", (event) => {
      event.preventDefault();

      // Do not propagate form submissions to the host page.
      event.stopPropagation();

      status.textContent = "";
      result.replaceChildren();

      try {
        const answers = collectAnswers(
          config,
          new FormData(form),
        );

        const decision = evaluateLocal(
          config,
          answers,
          this.#engine,
        );

        this.renderDecision(
          decision,
          config,
          result,
        );

      } catch {
        status.textContent =
          "The checker could not return a result. Check your answers or use the official guidance.";
      }
    });

    panel.append(form, result);

    this.shadowRoot.replaceChildren(
      style,
      panel,
    );
  }
    renderDecision(decision, config, container) {
    const panel = element("div", null, {
      class: "result",
      "data-outcome": decision.outcome,
    });

    const heading = element(
      "h2",
      outcomeLabels[decision.outcome],
      { tabindex: "-1" },
    );

    panel.append(
      element("p", "Your result"),
      heading,
    );

    if (decision.criteria?.length) {
      const list = element("ul");

      for (const criterion of decision.criteria) {
        const item = element("li");

        const criteriaLabels = config.criteria_spec;

        const label =
          criteriaLabels &&
          Object.hasOwn(criteriaLabels, criterion.id) &&
          typeof criteriaLabels[criterion.id] === "string"
            ? criteriaLabels[criterion.id]
            : criterion.id;

        item.append(
          element(
            "strong",
            resultLabels[criterion.result],
          ),
          document.createTextNode(`: ${label}`),
        );

        list.append(item);
      }

      panel.append(list);
    }

    if (decision.missing_inputs?.length) {
      panel.append(
        element(
          "h3",
          "Answers that could change this result",
        ),
      );

      const list = element("ul");

      for (const id of decision.missing_inputs) {
        const label =
          Object.hasOwn(config.questions_spec, id)
            ? config.questions_spec[id].label
            : id;

        list.append(
          element("li", label),
        );
      }

      panel.append(list);
    }

    panel.append(
      element(
        "p",
        "The issuing agency makes the final decision.",
      ),
      element(
        "small",
        `Rule ${decision.version} · ${decision.status} · ${decision.as_of}`,
      ),
    );

    container.replaceChildren(panel);

    heading.focus();
  }
}
if (!customElements.get("kenri-check")) {
  customElements.define(
    "kenri-check",
    KenriCheck,
  );
}
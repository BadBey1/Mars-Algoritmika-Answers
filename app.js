const checkBtn = document.getElementById("checkAnswersBtn");
const clearBtn = document.getElementById("clearBtn");
const statusEl = document.getElementById("status");
const resultsEl = document.getElementById("results");

function setStatus(message, isSuccess = false) {
  statusEl.innerHTML = message;
  statusEl.classList.toggle("success", isSuccess);
}

checkBtn.addEventListener("click", async () => {
  resultsEl.innerHTML = "";
  setStatus("Scanning page for answers...");

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) {
    setStatus("No active tab found.");
    return;
  }

  try {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: "MAIN",
      func: () => {
        const BADGE_CLASS = "mars-answer-badge";
        const HIGHLIGHT_ATTR = "data-mars-highlighted";
        const HANDLED_ATTR = "data-mars-handled";
        const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

        document.querySelectorAll(`.${BADGE_CLASS}`).forEach((el) => el.remove());
        document.querySelectorAll(`[${HIGHLIGHT_ATTR}]`).forEach((el) => {
          el.style.outline = "";
          el.style.borderRadius = "";
          el.style.flexWrap = "";
          el.removeAttribute(HIGHLIGHT_ATTR);
        });
        document.querySelectorAll(`[${HANDLED_ATTR}]`).forEach((el) => {
          el.removeAttribute(HANDLED_ATTR);
        });

        const matchedValues = [];

        function getFiber(el) {
          if (!el) return null;
          const key = Object.keys(el).find(
            (k) => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$")
          );
          return key ? el[key] : null;
        }

        function collectUuids(val, seen = new WeakSet(), out = new Set()) {
          if (!val || typeof val !== "object") {
            if (typeof val === "string" && UUID_RE.test(val)) out.add(val.toLowerCase());
            return out;
          }
          if (seen.has(val)) return out;
          seen.add(val);

          if (Array.isArray(val)) {
            for (const item of val) collectUuids(item, seen, out);
            return out;
          }

          for (const [k, v] of Object.entries(val)) {
            if (
              k === "stateNode" ||
              k === "return" ||
              k === "child" ||
              k === "sibling" ||
              k === "_owner"
            ) {
              continue;
            }
            if (typeof v === "string" && UUID_RE.test(v)) out.add(v.toLowerCase());
            else if (v && typeof v === "object") collectUuids(v, seen, out);
          }
          return out;
        }

        function getCardUuids(el, maxDepth = 6) {
          let f = getFiber(el);
          const uuids = new Set();
          for (let depth = 0; f && depth < maxDepth; depth++, f = f.return) {
            for (const id of collectUuids(f.memoizedProps)) {
              uuids.add(id);
            }
          }
          return uuids;
        }

        function findMultipleChoiceMechanic(el) {
          let f = getFiber(el);
          while (f) {
            const m = f.memoizedProps?.mechanic;
            if (m && m.type === "math-multiple-choice" && (m.correctChoices || m.options)) {
              return m;
            }
            f = f.return;
          }
          return null;
        }

        function findProblemsArray(el) {
          let f = getFiber(el);
          while (f) {
            const probs = f.memoizedProps?.problems;
            if (Array.isArray(probs) && probs.length > 0 && probs[0]?.answers) {
              return probs;
            }
            f = f.return;
          }
          return null;
        }

        function findCoordinateGridMechanic(el) {
          let f = getFiber(el);
          while (f) {
            const m = f.memoizedProps?.mechanic;
            if (m && m.type === "math-coordinate-grid" && Array.isArray(m.children)) {
              return m;
            }
            f = f.return;
          }
          return null;
        }

        function findCategorizationMechanic(el) {
          let f = getFiber(el);
          while (f) {
            const m = f.memoizedProps?.mechanic;
            if (m && m.type === "math-categorization" && Array.isArray(m.children)) {
              return m;
            }
            f = f.return;
          }
          return null;
        }

        function getTileElementMeta(el) {
          let f = getFiber(el);
          for (let depth = 0; f && depth < 10; depth++, f = f.return) {
            const elem = f.memoizedProps?.element;
            if (elem && elem.type === "text-dnd" && elem.name !== undefined) {
              return elem;
            }
          }
          return null;
        }

        function getChoiceIdFromItem(item) {
          const targets = [
            item.querySelector('input[type="radio"], input[type="checkbox"]'),
            item.querySelector("label"),
            item
          ].filter(Boolean);

          for (const target of targets) {
            let f = getFiber(target);
            for (let i = 0; f && i < 8; i++, f = f.return) {
              const id = f.memoizedProps?.id;
              if (typeof id === "string" && id.length > 0) {
                return id;
              }
            }
          }
          return null;
        }

        function getFillBlanksMeta(inputEl) {
          let f = getFiber(inputEl);
          let slotName = null;
          let problemItem = null;
          let mechanic = null;

          for (let d = 0; f && d < 16; d++, f = f.return) {
            const p = f.memoizedProps;
            if (!p) continue;
            if (!slotName && typeof p.slotName === "string" && p.slotName.length > 0) {
              slotName = p.slotName;
            }
            if (!problemItem && p.item && p.item.type === "fill-blanks-v2-problem") {
              problemItem = p.item;
            }
            if (!mechanic && p.mechanic && p.mechanic.type === "math-fill-blanks-v2") {
              mechanic = p.mechanic;
            }
          }

          if (!problemItem && !mechanic) return null;
          return { slotName, problemItem, mechanic };
        }

        function extractAnswerForSlot(slotName, problemItem, mechanic) {
          const varCorrect =
            problemItem?.variablesCorrectValue?.[slotName] ??
            mechanic?.variablesCorrectValue?.[slotName];
          if (varCorrect !== undefined && varCorrect !== null && String(varCorrect).trim() !== "") {
            return String(varCorrect).trim();
          }

          const expr = String(problemItem?.checkExpression || "").trim();
          if (expr && slotName) {
            const escapedSlot = slotName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            const eqMatch = expr.match(
              new RegExp(`\\b${escapedSlot}\\s*(?:===|==|=)\\s*(.+?)(?:\\s*(?:&&|\\|\\|)|$)`)
            );
            if (eqMatch && eqMatch[1]) {
              return eqMatch[1].trim().replace(/^['"]|['"]$/g, "");
            }
          }

          return null;
        }

        function getDraggableProblemId(el) {
          const qaId = el.getAttribute("data-qa-id") || "";
          const match = qaId.match(/^draggableProblemId-(.+)$/);
          if (match && match[1]) return match[1];

          let f = getFiber(el);
          for (let d = 0; f && d < 10; d++, f = f.return) {
            const p = f.memoizedProps;
            if (typeof p?.id === "string" && p.id.length > 0) return p.id;
            if (typeof p?.problem?.id === "string" && p.problem.id.length > 0) return p.problem.id;
          }
          return null;
        }

        function makeBadge(text) {
          const badge = document.createElement("div");
          badge.className = BADGE_CLASS;
          badge.textContent = text;
          badge.style.cssText = [
            "display: block",
            "width: 100%",
            "flex-basis: 100%",
            "margin-top: 6px",
            "padding: 4px 8px",
            "font-size: 12px",
            "font-weight: 600",
            "line-height: 1.3",
            "color: #064e3b",
            "background: #a7f3d0",
            "border: 1px solid #10b981",
            "border-radius: 6px",
            "box-sizing: border-box",
            "pointer-events: none"
          ].join(";");
          return badge;
        }

        function attachBelowBox(box, text) {
          if (!box || box.querySelector(`.${BADGE_CLASS}`)) return;
          box.style.display = "flex";
          box.style.flexWrap = "wrap";
          box.style.alignItems = "center";
          box.style.outline = "2px solid #10b981";
          box.style.borderRadius = "8px";
          box.setAttribute(HIGHLIGHT_ATTR, "true");
          box.appendChild(makeBadge(text));
        }

        const containers = Array.from(document.querySelectorAll('[data-qa-id^="mechanic-"]'));

        containers.forEach((container) => {
          // 1. math-multiple-choice
          const probe = container.querySelector('input[type="radio"], input[type="checkbox"], label');
          const mechanic = findMultipleChoiceMechanic(probe);
          if (mechanic) {
            const correctIdSet = new Set();

            if (mechanic.correctChoices && typeof mechanic.correctChoices === "object") {
              for (const [id, status] of Object.entries(mechanic.correctChoices)) {
                if (status === "correct" || status === true) {
                  correctIdSet.add(String(id));
                }
              }
            }

            if (correctIdSet.size === 0 && Array.isArray(mechanic.options)) {
              for (const opt of mechanic.options) {
                if (opt?.isCorrect === true && opt?.id) {
                  correctIdSet.add(String(opt.id));
                }
              }
            }

            if (correctIdSet.size > 0) {
              const items = Array.from(
                container.querySelectorAll('[data-qa-id="test-mechanic-item"]')
              );

              items.forEach((item) => {
                const choiceId = getChoiceIdFromItem(item);
                if (!choiceId || !correctIdSet.has(choiceId)) return;

                const labelText = `correct (${choiceId})`;
                attachBelowBox(item, `correctvalue: ${labelText}`);
                matchedValues.push({
                  label: `Choice ${choiceId}`,
                  value: labelText
                });
              });
            }
          }

          // 2. math-matching via problems[i].answers -> [leftUuid, rightUuid]
          const matchingNode = container.querySelector(
            '[data-qa-id="isItemRight-false"], [data-qa-id="isItemRight-true"]'
          );
          const problems = findProblemsArray(matchingNode);
          if (problems) {
            const leftCards = Array.from(
              container.querySelectorAll('[data-qa-id="isItemRight-false"]')
            ).map((card) => ({
              card,
              box: card.closest('[class*="sc-1uyg4ql-0"]') || card,
              uuids: getCardUuids(card),
              label: card.innerText.trim() || card.querySelector("img")?.getAttribute("src") || "Left"
            }));

            const rightCards = Array.from(
              container.querySelectorAll('[data-qa-id="isItemRight-true"]')
            ).map((card) => ({
              card,
              box: card.closest('[class*="sc-1uyg4ql-0"]') || card,
              uuids: getCardUuids(card),
              label: card.querySelector("img")?.getAttribute("src") || card.innerText.trim() || "Right"
            }));

            problems.forEach((prob, pairIdx) => {
              const answers = prob?.answers;
              if (!Array.isArray(answers) || answers.length < 2) return;

              const leftId = String(answers[0]).toLowerCase();
              const rightId = String(answers[1]).toLowerCase();
              const pairNum = pairIdx + 1;

              const leftMatch = leftCards.find((item) => item.uuids.has(leftId));
              const rightMatch = rightCards.find((item) => item.uuids.has(rightId));

              if (leftMatch) {
                attachBelowBox(leftMatch.box, `Pair ${pairNum} (Left)`);
              }
              if (rightMatch) {
                attachBelowBox(rightMatch.box, `Pair ${pairNum} (Right)`);
              }

              matchedValues.push({
                label: `Match Pair ${pairNum}`,
                value: `${leftMatch?.label || leftId} <-> ${rightMatch?.label || rightId}`
              });
            });
          }

          // 3. math-coordinate-grid via mechanic.children (coordinate-grid-problem)
          const gridTileProbe = container.querySelector('[data-qa-id="elementTextDnD"]');
          const gridMechanic = findCoordinateGridMechanic(gridTileProbe);
          if (gridMechanic) {
            const tileItems = Array.from(
              container.querySelectorAll('[data-qa-id="elementTextDnD"]')
            ).map((tile) => {
              const meta = getTileElementMeta(tile);
              return {
                tileName: meta?.name !== undefined ? String(meta.name) : "",
                tileText: (meta?.html || tile.innerText || "").trim()
              };
            });

            const colEls = Array.from(
              container.querySelectorAll('[data-qa-id^="columnIndex-"]')
            );

            gridMechanic.children.forEach((prob, idx) => {
              const expectedAnswer = String(
                prob?.answer ?? (Array.isArray(prob?.uniqAnswers) ? prob.uniqAnswers[0] : "") ?? ""
              );
              if (!expectedAnswer) return;

              const matchedTile = tileItems.find((t) => t.tileName === expectedAnswer);
              const displayVal = matchedTile?.tileText || `#${expectedAnswer}`;
              const slotNum = idx + 1;

              const colEl = colEls[idx];
              if (colEl && !colEl.querySelector(`.${BADGE_CLASS}`)) {
                colEl.style.outline = "2px solid #10b981";
                colEl.style.borderRadius = "6px";
                colEl.setAttribute(HIGHLIGHT_ATTR, "true");

                const badge = document.createElement("div");
                badge.className = BADGE_CLASS;
                badge.textContent = `${slotNum}: ${displayVal}`;
                badge.style.cssText = [
                  "margin-top: 4px",
                  "padding: 2px 6px",
                  "font-size: 11px",
                  "font-weight: 700",
                  "text-align: center",
                  "color: #064e3b",
                  "background: #a7f3d0",
                  "border: 1px solid #10b981",
                  "border-radius: 5px",
                  "pointer-events: none"
                ].join(";");
                colEl.appendChild(badge);
              }

              matchedValues.push({
                label: `Slot ${slotNum} (${prob?.name || slotNum})`,
                value: displayVal
              });
            });
          }

          // 4. math-categorization via mechanic.children -> category & problem IDs
          const dragProbe = container.querySelector('[data-qa-id^="draggableProblemId-"]');
          const catMechanic = findCategorizationMechanic(dragProbe);
          if (catMechanic) {
            const problemToCategory = new Map();

            catMechanic.children.forEach((child) => {
              const catName = String(
                child?.text ?? child?.config?.mechanic?.text ?? child?.title ?? `Category ${child?.id}`
              ).trim();

              const problemLists = [
                child?.correctSortedProblems,
                child?.problems,
                child?.config?.mechanic?.problems
              ];

              for (const list of problemLists) {
                if (!Array.isArray(list)) continue;
                for (const pid of list) {
                  if (pid !== undefined && pid !== null) {
                    problemToCategory.set(String(pid), catName);
                  }
                }
              }
            });

            const problemMetaMap = new Map();
            if (Array.isArray(catMechanic.problems)) {
              catMechanic.problems.forEach((p) => {
                if (p?.id) {
                  problemMetaMap.set(String(p.id), p.image?.name || p.image?.url || String(p.id));
                }
              });
            }

            const dragCards = Array.from(
              container.querySelectorAll('[data-qa-id^="draggableProblemId-"]')
            );

            dragCards.forEach((card) => {
              const probId = getDraggableProblemId(card);
              if (!probId) return;

              const catName = problemToCategory.get(probId);
              if (!catName) return;

              attachBelowBox(card, `Category: ${catName}`);
              matchedValues.push({
                label: problemMetaMap.get(probId) || `Item ${probId}`,
                value: catName
              });
            });
          }
        });

        // 5. math-fill-blanks-v2 inputs (checkExpression / variablesCorrectValue)
        const allInputs = Array.from(document.querySelectorAll("input"));
        allInputs.forEach((el, index) => {
          if (el.type === "radio" || el.type === "checkbox") return;
          const fb = getFillBlanksMeta(el);
          if (!fb) return;

          const answerVal = extractAnswerForSlot(fb.slotName, fb.problemItem, fb.mechanic);
          if (!answerVal) return;

          el.setAttribute(HANDLED_ATTR, "true");
          const targetBox = el.closest('[class*="sc-vcm604-0"]') || el.parentElement || el;
          const slotLabel = fb.slotName ? `${fb.slotName} = ${answerVal}` : answerVal;
          attachBelowBox(targetBox, `answer: ${slotLabel}`);

          matchedValues.push({
            label: fb.slotName ? `Slot ${fb.slotName}` : `Input #${index + 1}`,
            value: answerVal
          });
        });

        // 6. Fallback: DOM [correctvalue] attributes on <input> elements
        allInputs.forEach((el, index) => {
          if (el.hasAttribute(HANDLED_ATTR)) return;
          const holder = el.hasAttribute("correctvalue") ? el : el.closest("[correctvalue]");
          if (!holder) return;

          const rawAttr = holder.getAttribute("correctvalue");
          const displayValue =
            rawAttr && rawAttr.trim() !== "" ? rawAttr.trim() : "(present on parent element)";

          const itemCard =
            holder.closest('[data-qa-id="test-mechanic-item"]') || holder.closest("label") || el;
          attachBelowBox(itemCard, `correctvalue: ${displayValue}`);

          matchedValues.push({
            label: `Input #${index + 1}`,
            value: displayValue
          });
        });

        return {
          foundInputs: allInputs.length,
          foundMechanics: containers.length,
          matchedValues
        };
      }
    });

    if (result.matchedValues.length === 0) {
      setStatus(
        `Scanned <strong>${result.foundMechanics}</strong> mechanic container(s) and <strong>${result.foundInputs}</strong> <code>&lt;input&gt;</code> element(s), but found no matching answers.`
      );
      return;
    }

    setStatus(
      `Displayed <strong>${result.matchedValues.length}</strong> matching answer badge(s).`,
      true
    );

    resultsEl.innerHTML = result.matchedValues
      .map(
        (item) =>
          `<div class="result-item"><strong>${escapeHtml(item.label)}:</strong> ${escapeHtml(item.value)}</div>`
      )
      .join("");
  } catch (err) {
    setStatus(`Cannot run on this page: ${escapeHtml(err.message)}`);
  }
});

clearBtn.addEventListener("click", async () => {
  resultsEl.innerHTML = "";
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  if (tab?.id) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: "MAIN",
        func: () => {
          document.querySelectorAll(".mars-answer-badge").forEach((el) => el.remove());
          document.querySelectorAll("[data-mars-highlighted]").forEach((el) => {
            el.style.outline = "";
            el.style.borderRadius = "";
            el.style.flexWrap = "";
            el.removeAttribute("data-mars-highlighted");
          });
          document.querySelectorAll("[data-mars-handled]").forEach((el) => {
            el.removeAttribute("data-mars-handled");
          });
        }
      });
    } catch {
      // Ignore errors on restricted pages when clearing popup UI
    }
  }

  setStatus("Cleared displayed answers.");
});

function escapeHtml(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
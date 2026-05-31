// Synthetic fixtures only — no production signed values touched.
// Tests for the Phase 7D-b HRCHR validation-hints shim.
//
// Runs under vitest with the default jsdom environment (see vite.config.js).

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

import { initHrchrValidationHints } from "../hrchrValidationHints";

const ORIGIN = "https://hrchr.example.test";

// ---------- Helpers --------------------------------------------------------

function setMeta(value) {
  const existing = document.head.querySelector('meta[name="hrchr-origin"]');
  if (existing) existing.remove();
  if (value === null || typeof value === "undefined") return;
  const meta = document.createElement("meta");
  meta.setAttribute("name", "hrchr-origin");
  meta.setAttribute("content", value);
  document.head.appendChild(meta);
}

function mountPlaceholder(key) {
  const el = document.createElement("div");
  el.id = key;
  el.textContent = "placeholder:" + key;
  document.body.appendChild(el);
  return el;
}

function makeSignerPos(positions) {
  return [
    {
      signerObjId: "signer-1",
      placeHolder: [
        {
          Id: "p1",
          pos: positions
        }
      ]
    }
  ];
}

function pos(key, fieldName, response, type = "textbox") {
  return {
    key,
    type,
    options: { name: fieldName, response }
  };
}

function makeFetchResponse(body, ok = true, status = 200) {
  return Promise.resolve({
    ok,
    status,
    json: () => Promise.resolve(body)
  });
}

function flushAsync(ms = 80) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------- Lifecycle ------------------------------------------------------

let originalFetch;
let consoleInfoSpy;
let consoleWarnSpy;
let consoleErrorSpy;
let consoleLogSpy;

beforeEach(() => {
  originalFetch = global.fetch;
  setMeta(ORIGIN);
  consoleInfoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
  consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  global.fetch = originalFetch;
  setMeta(null);
  document.body.innerHTML = "";
  // Drop any injected <style id="hrchr-hints-style">.
  const lingeringStyle = document.getElementById("hrchr-hints-style");
  if (lingeringStyle) lingeringStyle.remove();
  consoleInfoSpy.mockRestore();
  consoleWarnSpy.mockRestore();
  consoleErrorSpy.mockRestore();
  consoleLogSpy.mockRestore();
  vi.useRealTimers();
});

// ---------- Tests ---------------------------------------------------------

describe("initHrchrValidationHints — degenerate inputs", () => {
  it("missing meta tag -> no-op", async () => {
    setMeta(null);
    global.fetch = vi.fn();
    const handle = initHrchrValidationHints({
      documentId: "doc-1",
      getSignerPos: () => [],
      getSignerObjectId: () => ""
    });
    await flushAsync();
    expect(global.fetch).not.toHaveBeenCalled();
    expect(document.querySelectorAll(".hrchr-hint-error").length).toBe(0);
    expect(typeof handle.teardown).toBe("function");
    handle.teardown();
  });

  it("endpoint 404 -> no-op (no DOM nodes injected, no throw)", async () => {
    global.fetch = vi.fn().mockReturnValue(
      Promise.resolve({
        ok: false,
        status: 404,
        json: () => Promise.resolve({ v: 1, reason: "not_available" })
      })
    );
    const handle = initHrchrValidationHints({
      documentId: "doc-1",
      getSignerPos: () => makeSignerPos([pos("k1", "field_a", "")]),
      getSignerObjectId: () => "signer-1"
    });
    await flushAsync();
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll(".hrchr-hint-error").length).toBe(0);
    expect(document.getElementById("hrchr-hints-style")).toBeNull();
    handle.teardown();
  });

  it("network error -> no-op", async () => {
    global.fetch = vi.fn().mockReturnValue(Promise.reject(new Error("nope")));
    const handle = initHrchrValidationHints({
      documentId: "doc-1",
      getSignerPos: () => makeSignerPos([pos("k1", "field_a", "")]),
      getSignerObjectId: () => "signer-1"
    });
    await flushAsync();
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll(".hrchr-hint-error").length).toBe(0);
    expect(consoleErrorSpy).not.toHaveBeenCalled();
    handle.teardown();
  });

  it("non-JSON body -> no-op", async () => {
    global.fetch = vi.fn().mockReturnValue(
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.reject(new Error("bad json"))
      })
    );
    const handle = initHrchrValidationHints({
      documentId: "doc-1",
      getSignerPos: () => makeSignerPos([pos("k1", "field_a", "")]),
      getSignerObjectId: () => "signer-1"
    });
    await flushAsync();
    expect(document.querySelectorAll(".hrchr-hint-error").length).toBe(0);
    handle.teardown();
  });

  it("envelope v != 1 -> no-op", async () => {
    global.fetch = vi
      .fn()
      .mockReturnValue(makeFetchResponse({ v: 2, rules: {}, fields: [] }));
    const handle = initHrchrValidationHints({
      documentId: "doc-1",
      getSignerPos: () => makeSignerPos([pos("k1", "field_a", "")]),
      getSignerObjectId: () => "signer-1"
    });
    await flushAsync();
    expect(document.querySelectorAll(".hrchr-hint-error").length).toBe(0);
    handle.teardown();
  });
});

describe("initHrchrValidationHints — happy path", () => {
  it("visibleWhen hides the dependent field", async () => {
    mountPlaceholder("k_a");
    mountPlaceholder("k_b");
    const signerPos = makeSignerPos([
      pos("k_a", "field_a", ""),
      pos("k_b", "field_b", "Y")
    ]);
    global.fetch = vi.fn().mockReturnValue(
      makeFetchResponse({
        v: 1,
        snapshotHash: "sha256:test",
        engineVersion: "7d.1",
        fields: [
          { fieldId: "field_a", widgetType: "textbox", placeholderRef: "h7d:a" },
          { fieldId: "field_b", widgetType: "textbox", placeholderRef: "h7d:b" }
        ],
        rules: {
          field_a: {
            conditions: {
              visibleWhen: {
                logic: "all",
                rules: [{ fieldId: "field_b", operator: "equals", value: "X" }]
              }
            }
          }
        }
      })
    );

    const handle = initHrchrValidationHints({
      documentId: "doc-1",
      getSignerPos: () => signerPos,
      getSignerObjectId: () => "signer-1"
    });
    await flushAsync(120);

    const aEl = document.getElementById("k_a");
    expect(aEl).not.toBeNull();
    expect(aEl.classList.contains("hrchr-hint-hidden")).toBe(true);
    const bEl = document.getElementById("k_b");
    expect(bEl.classList.contains("hrchr-hint-hidden")).toBe(false);
    handle.teardown();
  });

  it("invalid email shows inline message without leaking the raw value", async () => {
    mountPlaceholder("k_email");
    const signerPos = makeSignerPos([
      pos("k_email", "field_email", "not-an-email")
    ]);
    global.fetch = vi.fn().mockReturnValue(
      makeFetchResponse({
        v: 1,
        snapshotHash: "sha256:test",
        engineVersion: "7d.1",
        fields: [
          {
            fieldId: "field_email",
            widgetType: "textbox",
            placeholderRef: "h7d:email"
          }
        ],
        rules: {
          field_email: {
            validation: { type: "email" }
          }
        }
      })
    );

    const handle = initHrchrValidationHints({
      documentId: "doc-1",
      getSignerPos: () => signerPos,
      getSignerObjectId: () => "signer-1"
    });
    await flushAsync(120);
    document.dispatchEvent(new Event("change", { bubbles: true }));
    await flushAsync(120);

    const errNode = document.querySelector(".hrchr-hint-error");
    expect(errNode).not.toBeNull();
    expect(errNode.classList.contains("hrchr-hint-hidden")).toBe(false);
    expect(errNode.textContent.length).toBeGreaterThan(0);
    expect(errNode.textContent.toLowerCase()).not.toContain("not-an-email");

    // No console call may carry the raw value.
    for (const spy of [
      consoleInfoSpy,
      consoleWarnSpy,
      consoleErrorSpy,
      consoleLogSpy
    ]) {
      for (const call of spy.mock.calls) {
        const serialized = call
          .map((arg) =>
            typeof arg === "string" ? arg : JSON.stringify(arg ?? "")
          )
          .join(" ");
        expect(serialized).not.toContain("not-an-email");
      }
    }

    // One-time info log on success carries only snapshotHash + counts.
    expect(consoleInfoSpy).toHaveBeenCalled();
    const infoArgs = consoleInfoSpy.mock.calls[0];
    expect(infoArgs[0]).toContain("[hrchr-7d-b]");
    expect(infoArgs[1]).toMatchObject({
      snapshotHash: "sha256:test",
      fieldCount: 1
    });

    handle.teardown();
  });

  it("requiredWhen blocks submit + calls setIsAlert + prevents default", async () => {
    mountPlaceholder("k_bank");
    const finishBtn = document.createElement("button");
    finishBtn.setAttribute("data-hrchr-finish-btn", "true");
    finishBtn.textContent = "Finish";
    document.body.appendChild(finishBtn);

    const signerPos = makeSignerPos([
      pos("k_bank", "field_bank", ""),
      pos("k_pay", "field_payment", "direct_deposit")
    ]);

    global.fetch = vi.fn().mockReturnValue(
      makeFetchResponse({
        v: 1,
        snapshotHash: "sha256:test",
        engineVersion: "7d.1",
        fields: [
          {
            fieldId: "field_bank",
            widgetType: "textbox",
            placeholderRef: "h7d:bank"
          },
          {
            fieldId: "field_payment",
            widgetType: "textbox",
            placeholderRef: "h7d:pay"
          }
        ],
        rules: {
          field_bank: {
            conditions: {
              requiredWhen: {
                logic: "all",
                rules: [
                  {
                    fieldId: "field_payment",
                    operator: "equals",
                    value: "direct_deposit"
                  }
                ]
              }
            }
          }
        }
      })
    );

    const setIsAlert = vi.fn();
    const handle = initHrchrValidationHints({
      documentId: "doc-1",
      getSignerPos: () => signerPos,
      getSignerObjectId: () => "signer-1",
      setIsAlert
    });
    await flushAsync(120);

    const clickEvent = new MouseEvent("click", {
      bubbles: true,
      cancelable: true
    });
    finishBtn.dispatchEvent(clickEvent);
    await flushAsync(20);

    // The shim's capture-phase listener should have preventDefault'd the
    // event before any native handler could run.
    expect(clickEvent.defaultPrevented).toBe(true);
    expect(setIsAlert).toHaveBeenCalledTimes(1);
    const alertArg = setIsAlert.mock.calls[0][0];
    expect(alertArg).toMatchObject({ isShow: true });
    expect(typeof alertArg.alertMessage).toBe("string");
    // Alert must not leak fieldId or values.
    expect(alertArg.alertMessage).not.toContain("field_bank");
    expect(alertArg.alertMessage).not.toContain("direct_deposit");

    handle.teardown();
  });

  it("teardown removes injected nodes and stylesheet idempotently", async () => {
    mountPlaceholder("k_email2");
    const signerPos = makeSignerPos([
      pos("k_email2", "field_email", "bad")
    ]);
    global.fetch = vi.fn().mockReturnValue(
      makeFetchResponse({
        v: 1,
        snapshotHash: "sha256:test",
        engineVersion: "7d.1",
        fields: [
          {
            fieldId: "field_email",
            widgetType: "textbox",
            placeholderRef: "h7d:email"
          }
        ],
        rules: { field_email: { validation: { type: "email" } } }
      })
    );

    const handle = initHrchrValidationHints({
      documentId: "doc-1",
      getSignerPos: () => signerPos,
      getSignerObjectId: () => "signer-1"
    });
    await flushAsync(120);

    expect(document.querySelector(".hrchr-hint-error")).not.toBeNull();
    expect(document.getElementById("hrchr-hints-style")).not.toBeNull();

    handle.teardown();
    expect(document.querySelector(".hrchr-hint-error")).toBeNull();
    expect(document.getElementById("hrchr-hints-style")).toBeNull();

    // Idempotent — second call must not throw.
    expect(() => handle.teardown()).not.toThrow();
  });
});

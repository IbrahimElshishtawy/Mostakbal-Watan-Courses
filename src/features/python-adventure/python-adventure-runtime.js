// src/features/python-adventure/python-adventure-runtime.js
import { sanitizePythonCode, detectAndSanitizePythonCode } from "../../shared/utils/python-sanitizer.js";

export { sanitizePythonCode, detectAndSanitizePythonCode };

let skulptLoadingPromise = null;

/**
 * Dynamically loads Skulpt Python runtime from local vendor assets or CDN fallback.
 * @returns {Promise<boolean>}
 */
export async function ensurePythonRuntime() {
  if (window.Sk && window.Sk.builtin) {
    return true;
  }

  if (skulptLoadingPromise) {
    return skulptLoadingPromise;
  }

  skulptLoadingPromise = (async () => {
    try {
      const isSubdir = window.location.pathname.includes("/pages/");
      const localPrefix = isSubdir ? "../assets/vendor/skulpt/" : "assets/vendor/skulpt/";

      await loadScript(`${localPrefix}skulpt.min.js`);
      await loadScript(`${localPrefix}skulpt-stdlib.js`);
      return true;
    } catch (localErr) {
      console.warn("Local Skulpt load failed, trying CDN fallback:", localErr);
      try {
        await loadScript("https://cdn.jsdelivr.net/npm/skulpt@1.2.0/dist/skulpt.min.js");
        await loadScript("https://cdn.jsdelivr.net/npm/skulpt@1.2.0/dist/skulpt-stdlib.js");
        return true;
      } catch (cdnErr) {
        console.error("Failed to load Python execution engine:", cdnErr);
        throw new Error("تعذر تحميل محرك بايثون البرمجي. تحقق من اتصالك بالإنترنت.");
      }
    }
  })();

  return skulptLoadingPromise;
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${src}"]`);
    if (existing) {
      if (existing.dataset.loaded === "true" || window.Sk?.builtin) {
        resolve();
        return;
      }
      existing.addEventListener("load", () => resolve(), { once: true });
      existing.addEventListener("error", (err) => reject(err), { once: true });
      return;
    }
    const script = document.createElement("script");
    script.src = src;
    script.async = true;
    script.onload = () => {
      script.dataset.loaded = "true";
      resolve();
    };
    script.onerror = (err) => reject(err);
    document.head.appendChild(script);
  });
}

/**
 * Safely executes Python code inside Skulpt in the browser sandbox.
 * Accurately decouples interactive user input time from CPU execution limit.
 * @param {string} pythonCode
 * @param {object} options
 * @param {number} [options.timeoutMs=10000] - Infinite loop prevention
 * @param {function} [options.onOutput] - Real-time stdout stream
 * @param {function} [options.onInput] - Interactive prompt resolver
 * @returns {Promise<{ output: string, error: string | null, executionTimeMs: number }>}
 */
export async function runPythonCode(pythonCode, { timeoutMs = 10000, onOutput = null, onInput = null } = {}) {
  await ensurePythonRuntime();

  let outputBuffer = "";
  const startTime = performance.now();
  let totalInputTimeMs = 0;

  const handleOut = (text) => {
    outputBuffer += text;
    if (typeof onOutput === "function") {
      try {
        onOutput(outputBuffer);
      } catch (streamErr) {
        console.warn("Python onOutput error:", streamErr);
      }
    }
  };

  const builtinRead = (file) => {
    if (window.Sk.builtinFiles === undefined || window.Sk.builtinFiles["files"][file] === undefined) {
      throw new Error(`File not found: '${file}'`);
    }
    return window.Sk.builtinFiles["files"][file];
  };

  let activeTimeoutTimer = null;
  let remainingTimeoutMs = timeoutMs;
  let lastResumeTime = performance.now();
  let timeoutRejectFn = null;

  const pauseTimeout = () => {
    if (activeTimeoutTimer) {
      clearTimeout(activeTimeoutTimer);
      activeTimeoutTimer = null;
    }
    const elapsed = performance.now() - lastResumeTime;
    remainingTimeoutMs = Math.max(0, remainingTimeoutMs - elapsed);
  };

  const resumeTimeout = () => {
    lastResumeTime = performance.now();
    if (timeoutRejectFn) {
      activeTimeoutTimer = setTimeout(() => {
        timeoutRejectFn(new Error("TimeoutError: استغرق تنفيذ الكود وقتاً أطول من المسموح (تأكد من عدم وجود حلقة لا نهائية Infinite Loop)."));
      }, Math.max(remainingTimeoutMs, 1000));
    }
  };

  const handleInput = (promptText) => {
    pauseTimeout();
    const inputStart = performance.now();
    let val = "";
    try {
      if (typeof onInput === "function") {
        val = onInput(promptText);
      } else {
        val = window.prompt(promptText || "أدخل القيمة المطلوبة لبرنامج بايثون:") || "";
      }
    } finally {
      const inputDuration = performance.now() - inputStart;
      totalInputTimeMs += inputDuration;

      // Echo prompt and user response to output buffer so terminal displays natural conversation
      if (promptText) {
        handleOut(promptText);
      }
      handleOut(val + "\n");

      // Shift Skulpt internal execution timestamps so input waiting is not penalized
      if (window.Sk) {
        if (window.Sk.execStart instanceof Date) {
          window.Sk.execStart = new Date(window.Sk.execStart.getTime() + inputDuration);
        } else if (typeof window.Sk.execStart === "number") {
          window.Sk.execStart += inputDuration;
        }

        if (window.Sk.lastYield instanceof Date) {
          window.Sk.lastYield = new Date(window.Sk.lastYield.getTime() + inputDuration);
        } else if (typeof window.Sk.lastYield === "number") {
          window.Sk.lastYield += inputDuration;
        }
      }

      resumeTimeout();
    }
    return val;
  };

  const hasInput = pythonCode && /\binput\s*\(/.test(pythonCode);
  const effectiveExecLimit = hasInput ? Math.max(timeoutMs, 60000) : timeoutMs;

  window.Sk.configure({
    output: handleOut,
    read: builtinRead,
    inputfun: handleInput,
    inputfunTakesPrompt: true,
    execLimit: effectiveExecLimit,
    killableWhile: true,
    __future__: window.Sk.python3
  });

  try {
    const sanitizedCode = sanitizePythonCode(pythonCode);

    const promise = window.Sk.misceval.asyncToPromise(() => {
      return window.Sk.importMainWithBody("<stdin>", false, sanitizedCode, true);
    });

    // Enforce strict client-side timeout promise race decoupled from user input
    const timeoutPromise = new Promise((_, reject) => {
      timeoutRejectFn = reject;
      lastResumeTime = performance.now();
      activeTimeoutTimer = setTimeout(() => {
        reject(new Error("TimeoutError: استغرق تنفيذ الكود وقتاً أطول من المسموح (تأكد من عدم وجود حلقة لا نهائية Infinite Loop)."));
      }, remainingTimeoutMs);
    });

    await Promise.race([promise, timeoutPromise]);

    if (activeTimeoutTimer) {
      clearTimeout(activeTimeoutTimer);
      activeTimeoutTimer = null;
    }

    const executionTimeMs = Math.max(1, Math.round(performance.now() - startTime - totalInputTimeMs));
    return {
      output: outputBuffer,
      error: null,
      executionTimeMs
    };

  } catch (err) {
    if (activeTimeoutTimer) {
      clearTimeout(activeTimeoutTimer);
      activeTimeoutTimer = null;
    }
    const executionTimeMs = Math.max(1, Math.round(performance.now() - startTime - totalInputTimeMs));
    const rawError = err.toString();
    const cleanError = cleanPythonErrorMessage(rawError);

    return {
      output: outputBuffer,
      error: cleanError,
      executionTimeMs
    };
  }
}

/**
 * Translates and cleans Python error messages for Arabic student readability.
 */
function cleanPythonErrorMessage(errStr) {
  if (!errStr) return "حدث خطأ غير معروف أثناء تشغيل الكود.";

  if (errStr.includes("TimeoutError") || errStr.includes("TimeLimitExceeded") || errStr.includes("TimeLimitError")) {
    return "⏱️ استغرق الكود وقتاً أطول من المسموح (تأكد من عدم وجود حلقة تكرار لا نهائية Infinite Loop).";
  }

  // Extract Line number if present
  let lineMatch = errStr.match(/on line (\d+)/i) || errStr.match(/line (\d+)/i);
  const lineInfo = lineMatch ? ` (السطر ${lineMatch[1]})` : "";

  if (errStr.includes("SyntaxError") || errStr.includes("ParseError") || errStr.includes("bad token") || errStr.includes("TokenError")) {
    return `❌ خطأ في صياغة الكود أو رمز غير مدعوم Syntax/ParseError${lineInfo}: تأكد من استخدام رموز المقارنة القياسية (مثل <= بدلاً من ≤) وإغلاق الأقواس وعلامات التنصيص والنقطتين :`;
  }
  if (errStr.includes("NameError")) {
    return `❌ خطأ في اسم المتغير أو الدالة NameError${lineInfo}: تم استخدام اسم لم يتم تعريفه مسبقاً.`;
  }
  if (errStr.includes("IndentationError")) {
    return `❌ خطأ في المسافات البادئة IndentationError${lineInfo}: بايثون تتطلب 4 مسافات دقيقة داخل الشروط والحلقات والدوال.`;
  }
  if (errStr.includes("TypeError")) {
    return `❌ خطأ في نوع البيانات TypeError${lineInfo}: تم تطبيق عملية غير متوافقة مع نوع المتغير.`;
  }
  if (errStr.includes("IndexError")) {
    return `❌ خطأ في الفهرس IndexError${lineInfo}: حاولت الوصول إلى عنصر غير موجود في القائمة.`;
  }
  if (errStr.includes("ZeroDivisionError")) {
    return `❌ خطأ رياضي ZeroDivisionError${lineInfo}: لا يمكن القسمة على الصفر.`;
  }

  // Strip Skulpt wrapper prefixes
  const cleanStr = errStr
    .replace(/^ExternalError:\s*/i, "")
    .replace(/^Error:\s*/i, "")
    .replace(/^ReferenceError:\s*/i, "");

  return `❌ خطأ أثناء التشغيل${lineInfo}: ${cleanStr}`;
}

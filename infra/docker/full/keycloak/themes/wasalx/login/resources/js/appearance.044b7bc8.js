(() => {
  const root = document.documentElement;
  const platform = location.pathname.includes("/realms/wasalx-platform/");
  const key = platform ? "wasalx-platform-auth-theme" : "wasalx.auth.theme";
  const media = matchMedia("(prefers-color-scheme: dark)");
  let preference = "system";
  try {
    const saved =
      localStorage.getItem(key) ??
      localStorage.getItem(platform ? "wasalx-platform-theme" : "wasalx.theme");
    if (["system", "light", "dark"].includes(saved)) preference = saved;
  } catch {
    /* Storage may be unavailable in a private browser. */
  }

  function apply() {
    root.dataset.appearance = preference;
    root.classList.toggle(
      "pf-v5-theme-dark",
      preference === "dark" || (preference === "system" && media.matches),
    );
  }
  apply();
  media.addEventListener("change", apply);
  document.addEventListener("DOMContentLoaded", () => {
    const language = document.getElementById("login-select-toggle");
    if (language) language.title = language.getAttribute("aria-label");
    // One button per other language replaces the native list, which stays the value source.
    const links = document.querySelector(".wasalx-auth-links");
    if (language && links) {
      for (const option of language.options) {
        if (option.selected) continue;
        const button = document.createElement("button");
        button.type = "button";
        button.className = "wasalx-language";
        button.title = language.title;
        const code = new URL(option.value, location.href).searchParams.get(
          "kc_locale",
        );
        button.lang = code;
        button.textContent = code === "ar" ? "العربية" : "English";
        button.addEventListener("click", () => {
          language.value = option.value;
          language.dispatchEvent(new Event("change", { bubbles: true }));
        });
        links.append(button);
      }
      language.closest(".pf-v5-c-login__main-header-utilities").hidden = true;
    }
    const select = document.getElementById("wasalx-auth-theme");
    if (!select) return;
    select.value = preference;
    select.closest("label").hidden = false;
    select.addEventListener("change", () => {
      if (!["system", "light", "dark"].includes(select.value)) return;
      preference = select.value;
      apply();
      try {
        localStorage.setItem(key, preference);
      } catch {
        /* The choice still works for this page. */
      }
    });

    // The compact disclosure in the page corner replaces the native list, which stays the value source.
    const menu = document.createElement("details");
    menu.className = "wasalx-preference wasalx-auth-appearance";
    menu.id = `${select.id}-menu`;
    const toggle = document.createElement("summary");
    toggle.setAttribute("aria-label", select.title);
    toggle.title = select.title;
    const icon = select.previousElementSibling;
    toggle.append(icon.cloneNode(true));
    const panel = document.createElement("div");
    panel.className = "wasalx-preference-panel";
    const heading = document.createElement("p");
    heading.textContent = select.title;
    panel.append(heading);
    const choices = Array.from(select.options, (option) => {
      const button = document.createElement("button");
      button.type = "button";
      const choiceIcon = icon.cloneNode(true);
      choiceIcon.dataset.choice = option.value;
      const label = document.createElement("span");
      label.textContent = option.textContent;
      button.append(choiceIcon, label);
      button.addEventListener("click", () => {
        menu.open = false;
        toggle.focus();
        select.value = option.value;
        update();
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      panel.append(button);
      return { button, option };
    });
    function update() {
      choices.forEach(({ button, option }) => {
        button.setAttribute(
          "aria-pressed",
          String(option.value === select.value),
        );
      });
    }
    update();
    menu.append(toggle, panel);
    const original = select.closest("label");
    original.after(menu);
    original.hidden = true;
    menu.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        menu.open = false;
        toggle.focus();
      }
    });
    for (const type of ["click", "focusin"])
      document.addEventListener(type, (event) => {
        if (!menu.contains(event.target)) menu.open = false;
      });
  });
})();

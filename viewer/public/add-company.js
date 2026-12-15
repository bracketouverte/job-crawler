// Runs on the career page: sends the job board addresses found in its code and its network calls, or the page
// itself when it is one.
function collect(target) {
  const board = /https?:(?:\/\/|\\\/\\\/)(?:[\w-]+\.)+(?:ashbyhq\.com|bamboohr\.com|greenhouse\.io|icims\.com|lever\.co|smartrecruiters\.com|teamtailor\.com|workable\.com|myworkdayjobs\.com|myworkdaysite\.com)[^\s"'<>]*/g;
  const calls = performance.getEntriesByType("resource").map((entry) => entry.name).join(" ");
  // Read from the elements too: there the browser has completed addresses such as "//jobs.lever.co/acme"
  const links = [...document.querySelectorAll("a[href], iframe[src], script[src]")].map((el) => String(el.href || el.src)).join(" ");
  const text = location.href.search(board) === 0 ? location.href : `${links} ${document.documentElement.innerHTML} ${calls}`;
  const found = (text.match(board) || []).map((link) => link.replace(/\\+\//g, "/").replace(/&amp;/g, "&").replace(/\\.*/, ""));
  window.open(`${target}#${encodeURIComponent(JSON.stringify([...new Set(found)].slice(0, 200)))}`);
}

const message = document.getElementById("message");
const list = document.getElementById("companies");

document.getElementById("bookmarklet").href =
  `javascript:${encodeURIComponent(`(${collect})(${JSON.stringify(location.origin + location.pathname)})`)}`;

async function ask(links, save) {
  const response = await fetch("/api/companies", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ links, save }),
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error);
  return body;
}

async function show(links) {
  message.textContent = "Looking for the company…";
  list.replaceChildren();
  try {
    const companies = await ask(links, false);
    message.textContent = companies.length === 0
      ? "No supported job board found on this page. Open one of its job ads, then try again."
      : companies.length === 1 ? "" : `${companies.length} companies found on this page. Add the ones you want.`;
    for (const company of companies) addRow(company, companies.length === 1);
  } catch (error) {
    message.textContent = `Failed: ${error.message}`;
  }
}

function addRow(company, now) {
  const name = document.createElement("strong");
  name.textContent = company.company;
  const provider = document.createElement("span");
  provider.className = "note";
  provider.textContent = company.provider;
  const state = document.createElement("span");
  const row = document.createElement("li");
  row.append(name, provider, state);
  list.append(row);

  if (company.known) {
    state.textContent = "Already in your list";
    return;
  }
  const add = async () => {
    state.textContent = "Adding…";
    try {
      await ask([company.link], true);
      state.textContent = company.provider === "workday"
        ? "Added, but Workday is not crawled for now"
        : "Added. Its jobs will come with the next crawl";
    } catch (error) {
      state.textContent = `Failed: ${error.message}`;
    }
  };
  if (now) {
    void add();
    return;
  }
  const button = document.createElement("button");
  button.className = "queue-btn";
  button.textContent = "Add";
  button.onclick = add;
  state.append(button);
}

function showHash() {
  if (location.hash.length < 2) return;
  let links;
  try {
    links = JSON.parse(decodeURIComponent(location.hash.slice(1)));
  } catch {
    links = [];
  }
  // A reload must not add again
  history.replaceState(null, "", location.pathname);
  void show(links);
}

document.getElementById("form").onsubmit = (event) => {
  event.preventDefault();
  void show([document.getElementById("address").value.trim()]);
};
window.addEventListener("hashchange", showHash);
showHash();

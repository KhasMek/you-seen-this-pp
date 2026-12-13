#!/usr/bin/env node
// Fetches starred repositories and star Lists for the authenticated user and
// writes site/data.json. Requires GH_TOKEN (classic PAT with `read:user`).

import { writeFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = resolve(ROOT, "site/data.json");
const TOKEN = process.env.GH_TOKEN;
const ENDPOINT = "https://api.github.com/graphql";

if (!TOKEN) {
  console.error("GH_TOKEN is not set. Create a classic PAT with the read:user scope.");
  process.exit(1);
}

let calls = 0;

async function gql(query, variables = {}) {
  calls++;
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: {
      Authorization: `bearer ${TOKEN}`,
      "Content-Type": "application/json",
      "User-Agent": "stars-site",
    },
    body: JSON.stringify({ query, variables }),
  });

  if (res.status === 401) throw new Error("401 from GitHub — token is invalid or expired.");
  if (!res.ok) throw new Error(`HTTP ${res.status} from GitHub: ${await res.text()}`);

  const body = await res.json();
  if (body.errors?.length) {
    const err = new Error(body.errors.map((e) => e.message).join("; "));
    err.graphql = body.errors;
    err.data = body.data;
    throw err;
  }
  return body.data;
}

/* ---------------------------------------------------------------- stars -- */

const STARS = `
query($cursor: String) {
  viewer {
    login
    name
    starredRepositories(
      first: 100
      after: $cursor
      orderBy: { field: STARRED_AT, direction: DESC }
    ) {
      totalCount
      pageInfo { hasNextPage endCursor }
      edges {
        starredAt
        node {
          id
          nameWithOwner
          description
          url
          homepageUrl
          stargazerCount
          forkCount
          isArchived
          isFork
          pushedAt
          createdAt
          primaryLanguage { name color }
          licenseInfo { spdxId }
          repositoryTopics(first: 20) { nodes { topic { name } } }
          owner { avatarUrl }
        }
      }
    }
  }
}`;

async function fetchStars() {
  const repos = [];
  let cursor = null;
  let viewer = null;

  for (;;) {
    const data = await gql(STARS, { cursor });
    const conn = data.viewer.starredRepositories;
    viewer ??= { login: data.viewer.login, name: data.viewer.name, total: conn.totalCount };

    for (const edge of conn.edges) {
      const r = edge.node;
      repos.push({
        id: r.id,
        name: r.nameWithOwner,
        description: r.description,
        url: r.url,
        homepage: r.homepageUrl || null,
        stars: r.stargazerCount,
        forks: r.forkCount,
        archived: r.isArchived,
        fork: r.isFork,
        pushedAt: r.pushedAt,
        createdAt: r.createdAt,
        starredAt: edge.starredAt,
        language: r.primaryLanguage?.name ?? null,
        languageColor: r.primaryLanguage?.color ?? null,
        license: r.licenseInfo?.spdxId ?? null,
        topics: r.repositoryTopics.nodes.map((n) => n.topic.name),
        avatar: r.owner.avatarUrl,
        lists: [],
      });
    }

    process.stdout.write(`\r  stars: ${repos.length}/${conn.totalCount}`);
    if (!conn.pageInfo.hasNextPage) break;
    cursor = conn.pageInfo.endCursor;
  }

  process.stdout.write("\n");
  return { viewer, repos };
}

/* ---------------------------------------------------------------- lists -- */
// Star Lists have no REST endpoint and the GraphQL side is thinly documented,
// so discover the shape by introspection rather than hardcoding field names.

const INTROSPECT = `
query($type: String!) {
  __type(name: $type) {
    fields {
      name
      type { name kind ofType { name kind ofType { name kind } } }
    }
  }
}`;

function unwrap(t) {
  while (t?.ofType) t = t.ofType;
  return t?.name ?? null;
}

async function discover() {
  const userFields = (await gql(INTROSPECT, { type: "User" })).__type?.fields ?? [];
  const listField = userFields.find(
    (f) => unwrap(f.type) === "UserListConnection" || f.name === "lists",
  );
  if (!listField) return null;

  const listFields = (await gql(INTROSPECT, { type: "UserList" })).__type?.fields ?? [];
  const have = new Set(listFields.map((f) => f.name));
  const itemsField = listFields.find(
    (f) => unwrap(f.type) === "UserListItemsConnection" || f.name === "items",
  );

  // Only ask for scalars we can confirm exist.
  const scalars = ["id", "name", "description", "slug", "isPrivate"].filter((f) => have.has(f));

  return { listField: listField.name, itemsField: itemsField?.name ?? null, scalars };
}

async function fetchLists() {
  const shape = await discover();
  if (!shape || !shape.itemsField) {
    console.warn("  lists: not exposed on this schema — skipping");
    return [];
  }

  if (!shape.scalars.includes("isPrivate")) {
    console.warn("  lists: cannot tell private lists from public ones — skipping");
    return [];
  }

  console.log(`  lists: viewer.${shape.listField} { ${shape.scalars.join(" ")} }`);

  const { listField, itemsField, scalars } = shape;
  const sel = scalars.join(" ");

  const LISTS = `
    query($cursor: String) {
      viewer {
        ${listField}(first: 100, after: $cursor) {
          pageInfo { hasNextPage endCursor }
          nodes {
            ${sel}
            ${itemsField}(first: 100) {
              totalCount
              pageInfo { hasNextPage endCursor }
              nodes { ... on Repository { nameWithOwner } }
            }
          }
        }
      }
    }`;

  // Follow-up query for lists with more than 100 items.
  const MORE = `
    query($id: ID!, $cursor: String) {
      node(id: $id) {
        ... on UserList {
          ${itemsField}(first: 100, after: $cursor) {
            pageInfo { hasNextPage endCursor }
            nodes { ... on Repository { nameWithOwner } }
          }
        }
      }
    }`;

  const lists = [];
  let skipped = 0;
  let cursor = null;

  for (;;) {
    const data = await gql(LISTS, { cursor });
    const conn = data.viewer[listField];

    for (const node of conn.nodes) {
      // The site is public, so a private list must not reach data.json.
      if (node.isPrivate) {
        skipped++;
        continue;
      }

      const items = node[itemsField];
      const repos = items.nodes.filter(Boolean).map((n) => n.nameWithOwner);
      let page = items.pageInfo;

      while (page.hasNextPage && node.id) {
        const more = (await gql(MORE, { id: node.id, cursor: page.endCursor })).node[itemsField];
        repos.push(...more.nodes.filter(Boolean).map((n) => n.nameWithOwner));
        page = more.pageInfo;
      }

      lists.push({
        name: node.name ?? "Untitled",
        slug: node.slug ?? null,
        description: node.description ?? null,
        repos,
      });
    }

    if (!conn.pageInfo.hasNextPage) break;
    cursor = conn.pageInfo.endCursor;
  }

  console.log(`  lists: ${lists.length} found, ${skipped} private skipped`);
  return lists;
}

/* ----------------------------------------------------------------- main -- */

async function main() {
  const started = Date.now();
  console.log("Fetching starred repositories...");
  const { viewer, repos } = await fetchStars();

  console.log("Fetching star lists...");
  let lists = [];
  try {
    lists = await fetchLists();
  } catch (err) {
    // A broken lists query should never take the whole build down.
    console.warn(`  lists: failed (${err.message}) — continuing without them`);
  }

  // Attach list membership to each repo.
  const byName = new Map(repos.map((r) => [r.name.toLowerCase(), r]));
  for (const list of lists) {
    for (const name of list.repos) {
      byName.get(name.toLowerCase())?.lists.push(list.name);
    }
  }

  const payload = {
    user: viewer.login,
    displayName: viewer.name,
    generatedAt: new Date().toISOString(),
    lists: lists.map((l) => ({
      name: l.name,
      slug: l.slug,
      description: l.description,
      count: l.repos.length,
    })),
    repos,
  };

  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(payload));

  const kb = (JSON.stringify(payload).length / 1024).toFixed(0);
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`\nWrote ${repos.length} repos, ${lists.length} lists (${kb} KB, ${calls} calls, ${secs}s)`);
}

main().catch((err) => {
  console.error(`\nBuild failed: ${err.message}`);
  process.exit(1);
});

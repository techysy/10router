import { NextResponse } from "next/server";
import { deleteCustomModelsByProvider, deleteProviderConnectionsByProvider, deleteProviderNode, getProviderConnections, getProviderNodeById, getProviderNodes, updateProviderConnection, updateProviderNode } from "@/models";
import { checkPrefixConflict } from "@/shared/utils/providerPrefix";
import { normalizeAuthHeaders, droppedAuthHeaderEndpoints, authHeadersDropWarning } from "@/shared/utils/endpointAuthHeaders";

// PUT /api/provider-nodes/[id] - Update provider node
export async function PUT(request, { params }) {
  try {
    const { id } = await params;
    const body = await request.json();
    const { name, prefix, apiType, baseUrl, authHeaders, customHeaders, website } = body;
    // issue #180: only "models" is consumed at request time — persist normalized
    // authHeaders and tell the caller which unknown endpoint keys were dropped,
    // instead of keeping a "chat"/"responses" key that silently does nothing.
    const cleanAuthHeaders = normalizeAuthHeaders(authHeaders);
    const droppedAuthEndpoints = droppedAuthHeaderEndpoints(authHeaders);
    const authHeadersWarning = droppedAuthEndpoints.length ? authHeadersDropWarning(droppedAuthEndpoints) : null;
    const node = await getProviderNodeById(id);

    if (!node) {
      return NextResponse.json({ error: "Provider node not found" }, { status: 404 });
    }

    if (!name?.trim()) {
      return NextResponse.json({ error: "Name is required" }, { status: 400 });
    }

    if (!prefix?.trim()) {
      return NextResponse.json({ error: "Prefix is required" }, { status: 400 });
    }

    // Normalize prefix to lowercase (see POST).
    const normalizedPrefix = prefix.trim().toLowerCase();

    // Reject prefixes that collide with a built-in provider id/alias or another
    // custom node (ignoring this node itself), otherwise routing is ambiguous.
    const existingNodes = await getProviderNodes();
    const conflict = checkPrefixConflict(normalizedPrefix, existingNodes, id);
    if (conflict) {
      return NextResponse.json(conflict, { status: 400 });
    }

    // Only validate apiType for OpenAI Compatible nodes
    if (node.type === "openai-compatible" && (!apiType || !["chat", "responses"].includes(apiType))) {
      return NextResponse.json({ error: "Invalid OpenAI compatible API type" }, { status: 400 });
    }

    if (!baseUrl?.trim()) {
      return NextResponse.json({ error: "Base URL is required" }, { status: 400 });
    }

    let sanitizedBaseUrl = baseUrl.trim();
    
    // Sanitize Base URL for Anthropic Compatible
    if (node.type === "anthropic-compatible") {
      sanitizedBaseUrl = sanitizedBaseUrl.replace(/\/$/, "");
      if (sanitizedBaseUrl.endsWith("/messages")) {
        sanitizedBaseUrl = sanitizedBaseUrl.slice(0, -9); // remove /messages
      }
    }

    // Sanitize Base URL for Custom Embedding (strip trailing slash and /embeddings)
    if (node.type === "custom-embedding") {
      sanitizedBaseUrl = sanitizedBaseUrl.replace(/\/$/, "");
      if (sanitizedBaseUrl.endsWith("/embeddings")) {
        sanitizedBaseUrl = sanitizedBaseUrl.slice(0, -"/embeddings".length);
      }
    }

    const updates = {
      name: name.trim(),
      prefix: normalizedPrefix,
      baseUrl: sanitizedBaseUrl,
      ...(authHeaders !== undefined ? { authHeaders: cleanAuthHeaders } : {}),
      // #149: cleared in the UI (empty text) → null so a removed header list
      // actually unsets instead of riding forever.
      ...(customHeaders !== undefined ? { customHeaders: customHeaders && typeof customHeaders === "object" && !Array.isArray(customHeaders) && Object.keys(customHeaders).length ? customHeaders : null } : {}),
      ...(website !== undefined ? { website: typeof website === "string" && /^https?:\/\//i.test(website.trim()) ? website.trim() : null } : {}),
    };

    if (node.type === "openai-compatible") {
      updates.apiType = apiType;
    }

    const updated = await updateProviderNode(id, updates);

    const connections = await getProviderConnections({ provider: id });
    await Promise.all(connections.map((connection) => (
      updateProviderConnection(connection.id, {
        providerSpecificData: {
          ...(connection.providerSpecificData || {}),
          prefix: normalizedPrefix,
          apiType: node.type === "openai-compatible" ? apiType : undefined,
          baseUrl: sanitizedBaseUrl,
          nodeName: updated.name,
          ...(authHeaders !== undefined ? { authHeaders: cleanAuthHeaders || undefined } : {}),
          ...(customHeaders !== undefined ? { customHeaders: customHeaders && typeof customHeaders === "object" && !Array.isArray(customHeaders) && Object.keys(customHeaders).length ? customHeaders : undefined } : {}),
          ...(website !== undefined ? { website: typeof website === "string" && /^https?:\/\//i.test(website.trim()) ? website.trim() : undefined } : {}),
        }
      })
    )));

    return NextResponse.json({ node: updated, ...(authHeadersWarning ? { warnings: [authHeadersWarning] } : {}) });
  } catch (error) {
    console.log("Error updating provider node:", error);
    return NextResponse.json({ error: "Failed to update provider node" }, { status: 500 });
  }
}

// DELETE /api/provider-nodes/[id] - Delete provider node and its connections
export async function DELETE(request, { params }) {
  try {
    const { id } = await params;
    const node = await getProviderNodeById(id);

    if (!node) {
      return NextResponse.json({ error: "Provider node not found" }, { status: 404 });
    }

    await deleteProviderConnectionsByProvider(id);
    await deleteCustomModelsByProvider(id);
    await deleteProviderNode(id);

    return NextResponse.json({ success: true });
  } catch (error) {
    console.log("Error deleting provider node:", error);
    return NextResponse.json({ error: "Failed to delete provider node" }, { status: 500 });
  }
}

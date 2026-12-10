import { getValidOAuthToken } from "./oauth-token-helper.ts";

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const GOOGLE_CLIENT_ID = Deno.env.get('GOOGLE_CLIENT_ID') || '';
const GOOGLE_CLIENT_SECRET = Deno.env.get('GOOGLE_CLIENT_SECRET') || '';
const SUPABASE_URL = Deno.env.get('SUPABASE_URL') || '';
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';

const supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

/**
 * Set app-level user context for RLS enforcement.
 */
async function setAppUserContext(userId: string): Promise<void> {
    await supabaseAdmin.rpc('set_app_user', { p_user_id: userId });
}

interface GoogleToken {
    access_token: string;
    refresh_token: string;
    expires_at: string;
}

/**
 * Get a valid access token for the user.
 */
async function getAccessToken(userId: string): Promise<string> {
    return getValidOAuthToken(userId, 'google');
}



/**
 * List user's Google Docs from Drive.
 */
export async function listDocuments(userId: string, limit: number = 10) {
    try {
        const token = await getAccessToken(userId);

        const url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent("mimeType='application/vnd.google-apps.document' and trashed = false")}&pageSize=${limit}&orderBy=modifiedTime desc&fields=files(id,name,modifiedTime,webViewLink)`;

        const response = await fetch(url, {
            headers: { 'Authorization': `Bearer ${token}` }
        });

        const data = await response.json();
        if (data.error) throw new Error(data.error.message);

        return data.files?.map((file: any) => ({
            id: file.id,
            name: file.name,
            modifiedTime: file.modifiedTime,
            url: file.webViewLink
        })) || [];
    } catch (e: any) {
        console.error('[DocsService] Error listing documents:', e);
        return [];
    }
}

/**
 * Get a Google Doc's content as plain text.
 */
export async function getDocument(userId: string, documentId: string) {
    try {
        const token = await getAccessToken(userId);

        const url = `https://docs.googleapis.com/v1/documents/`;

        const response = await fetch(url, {
            headers: { 'Authorization': `Bearer ${token}` }
        });

        const data = await response.json();
        if (data.error) throw new Error(data.error.message);

        const content = extractDocumentText(data.body?.content || []);

        return {
            id: data.documentId,
            title: data.title,
            content,
            url: `https://docs.google.com/document/d//edit`
        };
    } catch (e: any) {
        console.error('[DocsService] Error getting document:', e);
        throw e;
    }
}

function extractDocumentText(content: any[]): string {
    let text = '';

    for (const element of content) {
        if (element.paragraph) {
            for (const el of element.paragraph.elements || []) {
                if (el.textRun?.content) {
                    text += el.textRun.content;
                }
            }
        } else if (element.table) {
            for (const row of element.table.tableRows || []) {
                for (const cell of row.tableCells || []) {
                    text += extractDocumentText(cell.content || []);
                    text += '\t';
                }
                text += '\n';
            }
        }
    }

    return text.trim();
}

/**
 * Create a new Google Doc.
 */
export async function createDocument(userId: string, title: string, initialContent?: string) {
    const token = await getAccessToken(userId);

    const response = await fetch('https://docs.googleapis.com/v1/documents', {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({ title })
    });

    const data = await response.json();
    if (data.error) throw new Error(data.error.message);

    const documentId = data.documentId;

    if (initialContent && initialContent.trim().length > 0) {
        try {
            const insertResponse = await fetch(`https://docs.googleapis.com/v1/documents/:batchUpdate`, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${token}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    requests: [
                        {
                            insertText: {
                                location: { index: 1 },
                                text: initialContent
                            }
                        }
                    ]
                })
            });
            const insertData = await insertResponse.json();
            if (insertData.error) {
                throw new Error(insertData.error.message);
            }
        } catch (e: any) {
            throw new Error(`Document created but content failed: ${e.message}`);
        }
    }

    return {
        id: documentId,
        title: data.title,
        url: `https://docs.google.com/document/d//edit`
    };
}

/**
 * Append text to the end of a Google Doc.
 */
export async function appendToDocument(userId: string, documentId: string, text: string) {
    const token = await getAccessToken(userId);

    const docResponse = await fetch(`https://docs.googleapis.com/v1/documents/`, {
        headers: { 'Authorization': `Bearer ${token}` }
    });

    const doc = await docResponse.json();
    if (doc.error) throw new Error(doc.error.message);

    const lastElement = doc.body?.content?.[doc.body.content.length - 1];
    const endIndex = lastElement?.endIndex || 2;
    const insertIndex = Math.max(1, endIndex - 1);

    const isNewDoc = endIndex <= 2;
    const textToInsert = isNewDoc ? text : '\n' + text;

    const response = await fetch(`https://docs.googleapis.com/v1/documents/:batchUpdate`, {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            requests: [
                {
                    insertText: {
                        location: { index: insertIndex },
                        text: textToInsert
                    }
                }
            ]
        })
    });

    const data = await response.json();
    if (data.error) throw new Error(data.error.message);

    return {
        id: documentId,
        appended: textToInsert.length,
        url: `https://docs.google.com/document/d//edit`
    };
}

/**
 * Get document metadata only (without full content).
 */
export async function getDocumentInfo(userId: string, documentId: string) {
    const token = await getAccessToken(userId);

    const url = `https://docs.googleapis.com/v1/documents/?fields=documentId,title`;

    const response = await fetch(url, {
        headers: { 'Authorization': `Bearer ${token}` }
    });

    const data = await response.json();
    if (data.error) throw new Error(data.error.message);

    return {
        id: data.documentId,
        title: data.title,
        url: `https://docs.google.com/document/d//edit`
    };
}

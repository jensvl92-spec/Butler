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
 * Get all task lists.
 */
export async function getTaskLists(userId: string) {
    try {
        const token = await getAccessToken(userId);

        const response = await fetch('https://tasks.googleapis.com/tasks/v1/users/@me/lists', {
            headers: { 'Authorization': `Bearer ${token}` }
        });

        const data = await response.json();
        if (data.error) throw new Error(data.error.message);

        return data.items?.map((list: any) => ({
            id: list.id,
            title: list.title,
            updated: list.updated
        })) || [];
    } catch (e: any) {
        console.error('[TasksService] Error listing task lists:', e);
        return [];
    }
}

/**
 * Get tasks from a specific list.
 */
export async function getTasks(userId: string, taskListId: string = '@default', limit: number = 10) {
    try {
        const token = await getAccessToken(userId);

        const url = `https://tasks.googleapis.com/tasks/v1/lists//tasks?maxResults=${limit}&showCompleted=false`;

        const response = await fetch(url, {
            headers: { 'Authorization': `Bearer ${token}` }
        });

        const data = await response.json();
        if (data.error) throw new Error(data.error.message);

        return data.items?.map((task: any) => ({
            id: task.id,
            title: task.title,
            notes: task.notes || '',
            due: task.due,
            status: task.status,
            updated: task.updated
        })) || [];
    } catch (e: any) {
        console.error('[TasksService] Error listing tasks:', e);
        return [];
    }
}

/**
 * Create a new task.
 */
export async function createTask(userId: string, title: string, notes?: string, dueDate?: string, taskListId: string = '@default') {
    const token = await getAccessToken(userId);

    const taskBody: any = { title };
    if (notes) taskBody.notes = notes;
    if (dueDate) taskBody.due = new Date(dueDate).toISOString();

    const response = await fetch(`https://tasks.googleapis.com/tasks/v1/lists//tasks`, {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(taskBody)
    });

    const data = await response.json();
    if (data.error) throw new Error(data.error.message);

    return {
        id: data.id,
        title: data.title,
        notes: data.notes,
        due: data.due
    };
}

/**
 * Complete a task.
 */
export async function completeTask(userId: string, taskId: string, taskListId: string = '@default') {
    const token = await getAccessToken(userId);

    const response = await fetch(`https://tasks.googleapis.com/tasks/v1/lists//tasks/`, {
        method: 'PATCH',
        headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            status: 'completed'
        })
    });

    const data = await response.json();
    if (data.error) throw new Error(data.error.message);

    return true;
}

/**
 * Delete a task.
 */
export async function deleteTask(userId: string, taskId: string, taskListId: string = '@default') {
    const token = await getAccessToken(userId);

    const response = await fetch(`https://tasks.googleapis.com/tasks/v1/lists//tasks/`, {
        method: 'DELETE',
        headers: { 'Authorization': `Bearer ${token}` }
    });

    if (!response.ok) {
        const data = await response.json();
        throw new Error(data.error?.message || 'Failed to delete task');
    }

    return true;
}

/**
 * Create a new task list.
 */
export async function createTaskList(userId: string, title: string) {
    const token = await getAccessToken(userId);

    const response = await fetch('https://tasks.googleapis.com/tasks/v1/users/@me/lists', {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({ title })
    });

    const data = await response.json();
    if (data.error) throw new Error(data.error.message);

    return {
        id: data.id,
        title: data.title
    };
}

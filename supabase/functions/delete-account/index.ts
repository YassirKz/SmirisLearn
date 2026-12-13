import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { verifyApiKey, corsHeaders, checkOrgAccess, getCorsHeaders } from "../_shared/verify-api-key.ts";

function throwOnError(operation: string, error: any) {
  if (error) {
    console.error(`[delete-account] ${operation} failed:`, error);
    throw new Error(`Unable to ${operation}. The operation stopped; verify remaining organization data before retrying.`);
  }
}

/**
 * Supprime une organisation et toutes ses dépendances.
 * Peut être appelé :
 * - via DELETE /delete-account/accounts/{adminUserId}
 * - via DELETE /delete-account/organizations/{orgId} (réservé aux super admins)
 */
serve(async (req) => {
  const startTime = performance.now();
  let statusCode = 200;
  let responseBody: any = {};

  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: { ...corsHeaders, ...getCorsHeaders(req.headers.get("origin")), ...getCorsHeaders(req.headers.get("origin")) } });
  }

  try {
    const { keyData, supabase } = await verifyApiKey(req);

    const url = new URL(req.url);
    const pathParts = url.pathname.split("/").filter(p => p.length > 0);
    // Exemple : ["delete-account", "accounts", "uuid"] ou ["delete-account", "organizations", "uuid"]
    const lastPart = pathParts[pathParts.length - 1];
    const secondLastPart = pathParts[pathParts.length - 2] || "";

    let orgId: string | null = null;
    let userId: string | null = null;

    // Mode 1 : suppression par ID d'organisation (super admin uniquement)
    if (secondLastPart === "organizations") {
      if (!keyData.is_super_admin) {
        throw new Error("Only super admin can delete organization by ID");
      }
      orgId = lastPart;
    }
    // Mode 2 : suppression par ID d'admin (comportement normal)
    else {
      userId = lastPart;
      if (!userId) {
        throw new Error("Missing userId in path");
      }

      // Récupérer l'organisation liée à cet utilisateur
      const { data: profile, error: profileError } = await supabase
        .from("profiles")
        .select("organization_id")
        .eq("id", userId)
        .eq("role", "org_admin")
        .single();

      if (profileError || !profile?.organization_id) {
        throw new Error("User is not an organization admin or not found");
      }
      orgId = profile.organization_id;
    }

    if (!orgId) {
      throw new Error("Could not determine organization ID");
    }

    // Vérification de sécurité (IDOR)
    checkOrgAccess(keyData, orgId);

    // ─── 1. Récupérer tous les membres de l'organisation ───
    const { data: orgMembers, error: membersError } = await supabase
      .from("profiles")
      .select("id, role")
      .eq("organization_id", orgId);
    throwOnError("load organization members", membersError);

    // On exclut les super_admin (ils ne doivent pas être supprimés par cette fonction)
    const userIdsToDelete = (orgMembers || [])
      .filter((m: any) => m.role !== "super_admin")
      .map((m: any) => m.id);

    // ─── 2. Supprimer les dépendances (ordonné pour éviter les conflits FK) ───

    // 2.1 Supprimer les progrès des utilisateurs (user_progress)
    if (userIdsToDelete.length > 0) {
      const { error: progressError } = await supabase
        .from("user_progress")
        .delete()
        .in("user_id", userIdsToDelete);
      throwOnError("delete user progress", progressError);
    }

    // 2.2 Récupérer les groupes pour les membres
    const { data: groups, error: groupsLoadError } = await supabase
      .from("groups")
      .select("id")
      .eq("organization_id", orgId);
    throwOnError("load organization groups", groupsLoadError);
    const groupIds = (groups || []).map((g: any) => g.id);

    if (groupIds.length > 0) {
      // 2.2.1 Supprimer les membres des groupes
      const { error: gmError } = await supabase
        .from("group_members")
        .delete()
        .in("group_id", groupIds);
      throwOnError("delete group memberships", gmError);

      // 2.2.2 Supprimer les accès aux piliers des groupes
      const { error: gpaError } = await supabase
        .from("group_pillar_access")
        .delete()
        .in("group_id", groupIds);
      throwOnError("delete group pillar access", gpaError);
    }

    // 2.3 Supprimer les groupes
    if (groupIds.length > 0) {
      const { error: groupsError } = await supabase
        .from("groups")
        .delete()
        .in("id", groupIds);
      throwOnError("delete groups", groupsError);
    }

    // 2.4 Récupérer les piliers
    const { data: pillars, error: pillarsLoadError } = await supabase
      .from("pillars")
      .select("id")
      .eq("organization_id", orgId);
    throwOnError("load organization pillars", pillarsLoadError);
    const pillarIds = (pillars || []).map((p: any) => p.id);

    if (pillarIds.length > 0) {
      // 2.4.1 Récupérer les vidéos des piliers
      const { data: videos, error: videosLoadError } = await supabase
        .from("videos")
        .select("id")
        .in("pillar_id", pillarIds);
      throwOnError("load organization videos", videosLoadError);
      const videoIds = (videos || []).map((v: any) => v.id);

      if (videoIds.length > 0) {
        // 2.4.1.1 Supprimer les quiz liés aux vidéos
        const { error: quizzesError } = await supabase
          .from("quizzes")
          .delete()
          .in("video_id", videoIds);
        throwOnError("delete quizzes", quizzesError);

        // 2.4.1.2 Supprimer les vidéos
        const { error: videosError } = await supabase
          .from("videos")
          .delete()
          .in("id", videoIds);
        throwOnError("delete videos", videosError);
      }

      // 2.4.2 Supprimer les piliers
      const { error: pillarsError } = await supabase
        .from("pillars")
        .delete()
        .in("id", pillarIds);
      throwOnError("delete pillars", pillarsError);
    }

    // 2.5 Supprimer les invitations en attente
    const { error: invError } = await supabase
      .from("member_invitations")
      .delete()
      .eq("organization_id", orgId);
    throwOnError("delete member invitations", invError);

    // 2.6 Supprimer les notifications (si la table existe et a une colonne organization_id)
    {
      const { error: notifError } = await supabase
        .from("notifications")
        .delete()
        .eq("organization_id", orgId);
      throwOnError("delete organization notifications", notifError);
    }

    // 2.7 Détacher les profils (mettre organization_id à null)
    const { error: updateProfilesError } = await supabase
      .from("profiles")
      .update({ organization_id: null })
      .eq("organization_id", orgId);

    throwOnError("detach organization profiles", updateProfilesError);

    // ─── 3. Supprimer l'organisation ───
    const { error: deleteOrgError } = await supabase
      .from("organizations")
      .delete()
      .eq("id", orgId);

    if (deleteOrgError) throw deleteOrgError;

    // ─── 4. Supprimer les utilisateurs Auth (sauf super_admin) ───
    if (userIdsToDelete.length > 0) {
      const deletions = await Promise.all(
        userIdsToDelete.map((uid: string) => supabase.auth.admin.deleteUser(uid))
      );
      const failedDeletion = deletions.find((result: any) => result.error);
      throwOnError("delete organization auth users", failedDeletion?.error);
    }

    responseBody = {
      success: true,
      message: "Account and associated organization deleted permanently",
    };

  } catch (error) {
    statusCode = (error as any).status || 400;
    responseBody = { success: false, error: error.message };
  } finally {
    const responseTimeMs = Math.round(performance.now() - startTime);
    return new Response(JSON.stringify(responseBody), {
      status: statusCode,
      headers: { ...corsHeaders, ...getCorsHeaders(req.headers.get("origin")), "Content-Type": "application/json" },
    });
  }
});

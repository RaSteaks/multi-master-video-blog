import { UploadPageClient } from "@/components/UploadPageClient";

export default async function UploadPage({ searchParams }: {
  searchParams: Promise<{ projectId?: string; session?: string; edit?: string }>;
}) {
  const { projectId, session, edit } = await searchParams;
  // Only an identifier travels in the link; protected project details are loaded after authentication.
  const initialProjectId = typeof projectId === "string" && /^[1-9]\d*$/.test(projectId) ? projectId : undefined;
  const initialSessionId = typeof session === "string" && /^[a-f0-9-]{36}$/i.test(session) ? session : undefined;
  const initialEdit = edit === "1" && !initialSessionId;
  return <UploadPageClient key={`${initialSessionId ?? ""}:${initialProjectId ?? ""}:${initialEdit}`}
    initialEdit={initialEdit} initialProjectId={initialProjectId} initialSessionId={initialSessionId} />;
}

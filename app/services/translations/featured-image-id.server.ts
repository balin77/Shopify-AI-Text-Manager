/**
 * The featured image's OWN resource GID (CollectionImage / ArticleImage) of a
 * collection or article. It is cached nowhere and cannot be derived from the
 * parent's id (CLAUDE.md, "The featured-image alt is the THIRD translation
 * shape"), so it is read off the parent. ONE lookup for every caller - the
 * editor's save and invalidation (`ShopifyContentService`) and the retry list.
 * Throws on a GraphQL error; null = the parent has no featured image.
 */
export async function fetchFeaturedImageGid(
  admin: { graphql: (query: string, options?: { variables?: Record<string, unknown> }) => Promise<Response> },
  resourceId: string,
  resourceType: "Collection" | "Article",
): Promise<string | null> {
  const fieldName = resourceType === "Article" ? "article" : "collection";
  const response = await admin.graphql(
    `#graphql
        query getFeaturedImageId($id: ID!) {
          ${fieldName}(id: $id) {
            image { id }
          }
        }`,
    { variables: { id: resourceId } },
  );
  const payload = (await response.json()) as {
    data?: Record<string, { image?: { id?: string | null } | null } | null>;
    errors?: Array<{ message: string }>;
  };
  if (payload.errors?.length) throw new Error(payload.errors[0].message);
  return payload.data?.[fieldName]?.image?.id ?? null;
}

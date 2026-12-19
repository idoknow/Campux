import type { AdminTab, AuthenticatedMe, MainTab, Pagination, PendingAttachment, PostItem, PostsTab, TenantMetadata } from "@/types/app";
import { canAccess, type NavItem } from "@/lib/app-model";
import { AdminPage } from "@/features/admin/AdminPage";
import { PostPage } from "@/features/posts/PostPage";
import { PostColorPresetsProvider, PostsPage } from "@/features/posts/PostsPage";
import { StatsPage } from "@/features/stats/StatsPage";
import { ServicesPage } from "@/features/services/ServicesPage";
import { AiPage } from "@/features/ai/AiPage";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import { DesktopSidebar } from "./DesktopSidebar";
import { Header } from "./Header";
import { MobileTabBar } from "./MobileTabBar";

export function AppShell({
  activeTab,
  adminTab,
  me,
  navItems,
  metadata,
  posts,
  busy,
  dataLoading,
  postText,
  postBgColor,
  postTextColor,
  postFont,
  postsTab,
  postsPagination,
  anonymous,
  anonymousAvatar,
  pendingAttachments,
  topicQuery,
  topicSuggestions,
  selectedPostTags,
  onTopicQueryChange,
  onTopicClearAll,
  onTopicAdd,
  onTopicRemove,
  onActiveTabChange,
  onAdminTabChange,
  onAnonymousChange,
  onAnonymousAvatarChange,
  onBgColorChange,
  onTextColorChange,
  onFontChange,
  onFilesSelected,
  onLogout,
  onOpenOps,
  onSelectTenant,
  onPostTextChange,
  onPostsTabChange,
  onPostsPageChange,
  onRefreshTenantData,
  onRefreshMe,
  onMergePromptSkipped,
  adminUserDetailTarget,
  onOpenAdminUserDetail,
  onAdminUserDetailTargetConsumed,
  onOpenPostDetailFromAdmin,
  onRemoveAttachment,
  onSubmitPost,
}: {
  activeTab: MainTab;
  adminTab: AdminTab;
  me: AuthenticatedMe & { currentTenant: NonNullable<AuthenticatedMe["currentTenant"]>; currentMembership: NonNullable<AuthenticatedMe["currentMembership"]> };
  navItems: NavItem[];
  metadata: TenantMetadata;
  posts: PostItem[];
  busy: boolean;
  dataLoading: boolean;
  postText: string;
  postBgColor: string;
  postTextColor: string;
  postFont: string;
  postsTab: PostsTab;
  postsPagination: Pagination;
  anonymous: boolean;
  anonymousAvatar: string;
  pendingAttachments: PendingAttachment[];
  topicQuery: string;
  topicSuggestions: Array<{ id: string; name: string; color: string; postCount: number }>;
  selectedPostTags: Array<{ name: string; color?: string }>;
  onTopicQueryChange: (value: string) => void;
  onTopicClearAll: () => void;
  onTopicAdd: (name: string) => void;
  onTopicRemove: (name: string) => void;
  onActiveTabChange: (tab: MainTab) => void;
  onAdminTabChange: (tab: AdminTab) => void;
  onAnonymousChange: (value: boolean) => void;
  onAnonymousAvatarChange: (value: string) => void;
  onBgColorChange: (value: string) => void;
  onTextColorChange: (value: string) => void;
  onFontChange: (value: string) => void;
  onFilesSelected: (files: ArrayLike<File> | null) => void;
  onLogout: () => void;
  onOpenOps: (() => void) | undefined;
  onSelectTenant: (tenantId: string) => Promise<void>;
  onPostTextChange: (value: string) => void;
  onPostsTabChange: (tab: PostsTab) => void;
  onPostsPageChange: (page: number) => void;
  onRefreshTenantData: () => Promise<void>;
  onRefreshMe: () => Promise<void>;
  onMergePromptSkipped?: () => void;
  adminUserDetailTarget: { userId: string; nonce: number } | null;
  onOpenAdminUserDetail: (userId: string) => void;
  onAdminUserDetailTargetConsumed: () => void;
  onOpenPostDetailFromAdmin: (post: { id: string; displayId: number; status: string }) => void;
  onRemoveAttachment: (id: string) => void;
  onSubmitPost: () => void;
}) {
  return (
    <Tabs value={activeTab} onValueChange={(value) => onActiveTabChange(value as MainTab)} className="h-dvh overflow-hidden">
      <div className="h-dvh overflow-hidden bg-background md:flex">
        <DesktopSidebar
          activeTab={activeTab}
          me={me}
          navItems={navItems}
          selectedTenant={me.currentTenant}
          showPet={metadata.enableLingling}
          onLogout={onLogout}
          onOpenOps={onOpenOps}
          onSelectTenant={onSelectTenant}
        />

        <div className="flex h-dvh w-full flex-col overflow-hidden bg-background md:mx-auto md:max-w-[980px] md:border-x md:border-border">
          <Header me={me} selectedTenant={me.currentTenant} showPet={metadata.enableLingling} onLogout={onLogout} onOpenOps={onOpenOps} onSelectTenant={onSelectTenant} />

          <main className="min-h-0 flex-1 overflow-hidden">
            <TabsContent value="post" forceMount className="m-0 flex h-full min-h-0 flex-col overflow-hidden data-[state=active]:animate-in data-[state=active]:fade-in-0 data-[state=active]:slide-in-from-bottom-1 data-[state=inactive]:hidden duration-300">
              <PostPage
                busy={busy}
                loading={dataLoading}
                metadata={metadata}
                postText={postText}
                postBgColor={postBgColor}
                postTextColor={postTextColor}
                postFont={postFont}
                anonymous={anonymous}
                anonymousAvatar={anonymousAvatar}
                selectedTenant={me.currentTenant}
                pendingAttachments={pendingAttachments}
                topicQuery={topicQuery}
                topicSuggestions={topicSuggestions}
                selectedPostTags={selectedPostTags}
                onTopicQueryChange={onTopicQueryChange}
                onTopicClearAll={onTopicClearAll}
                onTopicAdd={onTopicAdd}
                onTopicRemove={onTopicRemove}
                onAnonymousChange={onAnonymousChange}
                onAnonymousAvatarChange={onAnonymousAvatarChange}
                onBgColorChange={onBgColorChange}
                onTextColorChange={onTextColorChange}
                onFontChange={onFontChange}
                onFilesSelected={onFilesSelected}
                onPostTextChange={onPostTextChange}
                onSubmit={onSubmitPost}
                onRemoveAttachment={onRemoveAttachment}
              />
            </TabsContent>

            <TabsContent value="posts" forceMount className="m-0 flex h-full min-h-0 flex-col overflow-hidden data-[state=active]:animate-in data-[state=active]:fade-in-0 data-[state=active]:slide-in-from-bottom-1 data-[state=inactive]:hidden duration-300">
              <PostColorPresetsProvider
                bgColorPresets={metadata.availableBgColors}
                textColorPresets={metadata.availableTextColors}
              >
                <PostsPage
                  tenantId={me.currentTenant.id}
                  posts={posts}
                  currentRole={me.currentMembership.role}
                  activeTab={postsTab}
                  visible={activeTab === "posts"}
                  minePagination={postsPagination}
                  mineLoading={dataLoading}
                  autoFollowOwnPosts={me.user.autoFollowOwnPosts}
                  enableMarkdownRender={metadata.enableMarkdownRender}
                  enableFeedback={metadata.enableFeedback}
                  enableGraduation={metadata.enableGraduation}
                  enableCampaigns={metadata.enableCampaigns}
                  enableTodayInHistory={metadata.enableTodayInHistory}
                  enableCommentManagement={metadata.enableCommentManagement}
                  allowUserDeleteOwnPostComments={metadata.allowUserDeleteOwnPostComments}
                  enableWebComments={metadata.enableWebComments}
                  enableCommentQzoneSync={metadata.enableCommentQzoneSync}
                  onMinePageChange={onPostsPageChange}
                  onTabChange={onPostsTabChange}
                  onRefresh={onRefreshTenantData}
                  onRefreshMe={onRefreshMe}
                />
              </PostColorPresetsProvider>
            </TabsContent>

            <TabsContent value="services" forceMount className="m-0 flex h-full min-h-0 flex-col overflow-hidden data-[state=active]:animate-in data-[state=active]:fade-in-0 data-[state=active]:slide-in-from-bottom-1 data-[state=inactive]:hidden duration-300">
              <ServicesPage
                me={me}
                metadata={metadata}
                loading={dataLoading}
                onProfileSaved={onRefreshMe}
                onMergePromptSkipped={onMergePromptSkipped}
              />
            </TabsContent>

            {canAccess(me.currentMembership.role, "admin") ? (
              <TabsContent value="ai" forceMount className="m-0 flex h-full min-h-0 flex-col overflow-hidden data-[state=active]:animate-in data-[state=active]:fade-in-0 data-[state=active]:slide-in-from-bottom-1 data-[state=inactive]:hidden duration-300">
                <AiPage me={me} />
              </TabsContent>
            ) : null}

            {canAccess(me.currentMembership.role, "reviewer") ? (
              <TabsContent value="stats" forceMount className="m-0 flex h-full min-h-0 flex-col overflow-hidden data-[state=active]:animate-in data-[state=active]:fade-in-0 data-[state=active]:slide-in-from-bottom-1 data-[state=inactive]:hidden duration-300">
                <StatsPage tenantId={me.currentTenant.id} loading={dataLoading} currentRole={me.currentMembership.role} onOpenUserDetail={onOpenAdminUserDetail} />
              </TabsContent>
            ) : null}

            {canAccess(me.currentMembership.role, "admin") ? (
              <TabsContent value="admin" forceMount className="m-0 flex h-full min-h-0 flex-col overflow-hidden data-[state=active]:animate-in data-[state=active]:fade-in-0 data-[state=active]:slide-in-from-bottom-1 data-[state=inactive]:hidden duration-300">
                <AdminPage
                  activeTab={adminTab}
                  currentUserId={me.user.id}
                  selectedTenant={me.currentTenant}
                  metadata={metadata}
                  detailTarget={adminUserDetailTarget}
                  onDetailTargetConsumed={onAdminUserDetailTargetConsumed}
                  onTabChange={onAdminTabChange}
                  onOpenPostDetail={onOpenPostDetailFromAdmin}
                  onSaved={async () => {
                    await Promise.all([onRefreshMe(), onRefreshTenantData()]);
                  }}
                />
              </TabsContent>
            ) : null}
          </main>
        </div>
      </div>

      <MobileTabBar navItems={navItems} value={activeTab} onValueChange={onActiveTabChange} />
    </Tabs>
  );
}

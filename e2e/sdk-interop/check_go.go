package main

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"time"

	"connectrpc.com/connect"
	"github.com/suyori-project/sdk-go/client"
	"github.com/suyori-project/sdk-go/conformance"
	apiv1 "github.com/suyori-project/sdk-go/gen/suyori/api/v1"
	opsv1 "github.com/suyori-project/sdk-go/gen/suyori/ops/v1"
	"github.com/suyori-project/sdk-go/secrets"
)

func mustEnv(key string) string {
	val := os.Getenv(key)
	if val == "" {
		panic("missing required env var " + key)
	}
	return val
}

func checkMode(ctx context.Context, label string, baseOpts ...connect.ClientOption) {
	publicURL := mustEnv("SUYORI_PUBLIC_URL")
	opsURL := mustEnv("SUYORI_OPS_URL")
	opsToken := secrets.New(mustEnv("SUYORI_OPS_TOKEN"))
	memberToken := secrets.New(mustEnv("SUYORI_MEMBER_TOKEN"))
	profileID := mustEnv("SUYORI_PROFILE_ID")
	mediaID := mustEnv("SUYORI_MEDIA_ID")

	anon := client.NewPublicClient(http.DefaultClient, publicURL, baseOpts...)
	providersResp, err := anon.Auth.ListAuthProviders(ctx, connect.NewRequest(&apiv1.ListAuthProvidersRequest{}))
	if err != nil {
		panic(fmt.Sprintf("%s ListAuthProviders failed: %v", label, err))
	}
	foundOIDC := false
	for _, p := range providersResp.Msg.GetProviders() {
		if p.GetPluginId() == "identity_oidc" {
			foundOIDC = true
		}
	}
	if !foundOIDC {
		panic(fmt.Sprintf("%s ListAuthProviders omitted identity_oidc", label))
	}

	if _, err := anon.Profile.ListProfiles(ctx, connect.NewRequest(&apiv1.ListProfilesRequest{})); connect.CodeOf(err) != connect.CodeUnauthenticated {
		panic(fmt.Sprintf("%s unauthenticated ListProfiles got %v, want unauthenticated", label, connect.CodeOf(err)))
	}

	authedOpts := append(append([]connect.ClientOption{}, baseOpts...), client.WithBearerToken(opsToken))
	authed := client.NewPublicClient(http.DefaultClient, publicURL, authedOpts...)
	profilesResp, err := authed.Profile.ListProfiles(ctx, connect.NewRequest(&apiv1.ListProfilesRequest{}))
	if err != nil {
		panic(fmt.Sprintf("%s ListProfiles failed: %v", label, err))
	}
	foundProfile := false
	for _, p := range profilesResp.Msg.GetProfiles() {
		if p.GetProfileId() == profileID {
			foundProfile = true
		}
	}
	if !foundProfile {
		panic(fmt.Sprintf("%s ListProfiles omitted seeded profile", label))
	}

	libResp, err := authed.Library.ListLibraryEntries(ctx, connect.NewRequest(&apiv1.ListLibraryEntriesRequest{
		ProfileId:    profileID,
		IncludeMedia: true,
	}))
	if err != nil {
		panic(fmt.Sprintf("%s ListLibraryEntries failed: %v", label, err))
	}
	foundMedia := false
	for _, e := range libResp.Msg.GetEntries() {
		if e.GetMedia().GetCanonicalId() == mediaID {
			foundMedia = true
		}
	}
	if !foundMedia {
		panic(fmt.Sprintf("%s ListLibraryEntries omitted seeded media", label))
	}

	anonOps := client.NewOpsClient(http.DefaultClient, opsURL, baseOpts...)
	if _, err := anonOps.GetSystemOverview(ctx, connect.NewRequest(&opsv1.GetSystemOverviewRequest{})); connect.CodeOf(err) != connect.CodeUnauthenticated {
		panic(fmt.Sprintf("%s anon OpsService got %v, want unauthenticated", label, connect.CodeOf(err)))
	}

	memberOpsOpts := append(append([]connect.ClientOption{}, baseOpts...), client.WithBearerToken(memberToken))
	memberOps := client.NewOpsClient(http.DefaultClient, opsURL, memberOpsOpts...)
	if _, err := memberOps.GetSystemOverview(ctx, connect.NewRequest(&opsv1.GetSystemOverviewRequest{})); connect.CodeOf(err) != connect.CodePermissionDenied {
		panic(fmt.Sprintf("%s member OpsService got %v, want permission_denied", label, connect.CodeOf(err)))
	}

	ops := client.NewOpsClient(http.DefaultClient, opsURL, authedOpts...)
	overview, err := ops.GetSystemOverview(ctx, connect.NewRequest(&opsv1.GetSystemOverviewRequest{}))
	if err != nil || overview.Msg.GetServerVersion() == "" {
		panic(fmt.Sprintf("%s GetSystemOverview failed: %v", label, err))
	}
	pluginsResp, err := ops.ListPluginStatuses(ctx, connect.NewRequest(&opsv1.ListPluginStatusesRequest{}))
	if err != nil || len(pluginsResp.Msg.GetPlugins()) == 0 {
		panic(fmt.Sprintf("%s ListPluginStatuses failed: %v", label, err))
	}
	infraResp, err := ops.GetInfrastructureStatus(ctx, connect.NewRequest(&opsv1.GetInfrastructureStatusRequest{}))
	if err != nil || len(infraResp.Msg.GetBackends()) < 6 {
		panic(fmt.Sprintf("%s GetInfrastructureStatus failed: %v", label, err))
	}
	fmt.Printf("PASS sdk-go (%s): Public API + OpsService RBAC verified\n", label)
}

func main() {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	checkMode(ctx, "proto")
	checkMode(ctx, "json", connect.WithProtoJSON())

	runnerURL := mustEnv("SUYORI_RUNNER_STORAGE_URL")
	report, err := conformance.CheckPluginConformanceURL(ctx, http.DefaultClient, runnerURL)
	if err != nil {
		panic(fmt.Sprintf("sdk-go conformance against live plugin-runner failed: %v", err))
	}
	if report.Manifest.GetId() != "storage_local" {
		panic(fmt.Sprintf("unexpected manifest id %q", report.Manifest.GetId()))
	}
	fmt.Printf("PASS sdk-go: live plugin-runner conformance verified (%s)\n", report.Manifest.GetId())
}

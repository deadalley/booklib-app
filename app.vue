<template>
  <!--
    Nuxt's default root. The key remounts the page only to show changes
    synced from other devices; navigation behaves as usual.
  -->
  <bl-library-unavailable v-if="libraryError" :reason="libraryError" />
  <NuxtLayout v-else :key="refreshKey">
    <NuxtRouteAnnouncer />
    <NuxtPage />
  </NuxtLayout>
</template>

<script setup lang="ts">
const { refreshKey } = useFolderSync()
const libraryError = useLibraryError()
</script>

<template>
  <main
    class="bg-surface-canvas grid min-h-dvh place-items-center px-4 py-10 sm:px-6"
  >
    <div
      class="paper-flat flex w-full max-w-md flex-col items-center gap-4 px-6 py-8 text-center sm:px-10 sm:py-10"
      role="alert"
    >
      <NuxtImg
        :src="getAssetPath('/book-graphics-3.svg')"
        width="240"
        height="240"
        alt=""
        class="h-auto w-40 sm:w-56"
      />
      <h3>Your library can’t be opened</h3>
      <p class="text-ink-secondary">
        BookLib couldn’t read your library, and has left it as it is. If another
        program is using the file, trying again in a moment may help.
      </p>
      <p
        class="bg-surface-subtle text-ink-secondary w-full rounded-lg px-3 py-2 text-left text-sm break-words"
      >
        {{ reason }}
      </p>
      <bl-button class="mt-2 justify-center" @click="tryAgain">
        Try again
      </bl-button>
    </div>
  </main>
</template>

<script setup lang="ts">
import { NuxtImg } from '#components'
import { getAssetPath } from '~/utils/assets'

/**
 * Shown instead of the app when the library can't be opened at startup, so
 * it doesn't look empty.
 */
defineProps<{ reason: string }>()

// Starts over, so everything that runs at startup gets its library
const tryAgain = () => window.location.reload()
</script>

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
      <p v-if="restoreError" class="text-primary text-sm font-semibold">
        {{ restoreError }}
      </p>
      <div
        class="mt-2 flex w-full flex-col-reverse gap-2 sm:w-auto sm:flex-row"
      >
        <bl-button
          v-if="backups.length"
          variant="secondary"
          class="justify-center"
          :loading="restoring"
          @click="openBackups"
        >
          Restore a backup
        </bl-button>
        <bl-button
          class="justify-center"
          :disabled="restoring"
          @click="tryAgain"
        >
          Try again
        </bl-button>
      </div>
    </div>

    <bl-modal v-model="choosing" size="sm" @confirm="onRestore">
      <template #title>Restore a backup</template>
      <p class="text-ink-secondary">
        Your library goes back to how it was then. BookLib keeps a copy of the
        one that can’t be opened.
      </p>
      <div
        class="mt-4 flex max-h-80 flex-col gap-2 overflow-y-auto p-0.5"
        role="radiogroup"
        aria-label="Backups"
      >
        <bl-option-card
          v-for="backup in backups"
          :key="backup.name"
          size="sm"
          indicator="radio"
          role="radio"
          :aria-checked="backup.name === chosen"
          :selected="backup.name === chosen"
          :title="formatBackupDate(backup.createdAt)"
          :description="`${BACKUP_REASONS[backup.reason]} · ${pluralBooks(backup.books)}`"
          @click="chosen = backup.name"
        />
      </div>
      <template #cancel-label>Cancel</template>
      <template #action-label>Restore</template>
    </bl-modal>
  </main>
</template>

<script setup lang="ts">
import { NuxtImg } from '#components'
import { BACKUP_REASONS, formatBackupDate } from '~/services/backups'
import { getAssetPath } from '~/utils/assets'

/**
 * Shown instead of the app when the library can't be opened at startup, so
 * it doesn't look empty.
 */
defineProps<{ reason: string }>()

const { backups, refresh, recover } = useBackups()

const choosing = ref(false)
const chosen = ref<string | null>(null)
const restoring = ref(false)
const restoreError = ref<string | null>(null)

// Starts over, so everything that runs at startup gets its library
const tryAgain = () => window.location.reload()

function openBackups() {
  chosen.value = backups.value[0]?.name ?? null
  choosing.value = true
}

async function onRestore() {
  if (!chosen.value) return
  restoring.value = true
  restoreError.value = null
  try {
    await recover(chosen.value)
    window.location.reload()
  } catch (error) {
    restoreError.value = `Couldn’t restore: ${error instanceof Error ? error.message : 'something went wrong'}.`
    restoring.value = false
  }
}

onMounted(() => {
  // Without a list of backups, trying again is all there is
  refresh().catch(() => {})
})
</script>

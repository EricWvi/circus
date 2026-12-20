import { LanguagesIcon, LogOutIcon, SettingsIcon } from "lucide-react"
import { useEffect } from "react"
import { useTranslation } from "react-i18next"
import { useNavigate } from "react-router"

import { useLogout } from "@/api/hooks"
import type { User } from "@/api/types"
import { useShowNotice } from "@/components/notice-context"
import { themeChoices } from "@/components/theme/theme-choices"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { useSidebar } from "@/components/ui/sidebar"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useMenuFocus } from "@/hooks/use-menu-focus"
import { isPreference, languageNames, languagePreferences } from "@/i18n/language"
import { i18n } from "@/i18n/i18n"
import { isTheme } from "@/settings/appearance"
import { useAppearance } from "@/settings/appearance-store"

/**
 * The signed-in user's avatar at the bottom of the icon rail, opening
 * account options. A failed sign-out shows as a notice, as does a theme or
 * language the server didn't save (the menu then shows the saved one).
 */
export function UserMenu({ user }: { user: User }) {
  const { t } = useTranslation()
  const {
    appearance: { theme, language },
    update,
    failed,
  } = useAppearance()
  const logout = useLogout()
  const focus = useMenuFocus()
  const navigate = useNavigate()
  const { isMobile, setOpenMobile } = useSidebar()
  const showNotice = useShowNotice()

  // Once per failure (`showNotice` is stable).
  useEffect(() => {
    if (failed) showNotice({ content: () => ({ title: i18n.t("settings.appearanceFailed"), lines: [] }) })
  }, [failed, showNotice])

  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild {...focus.trigger}>
            <button
              type="button"
              aria-label={user.email}
              data-user-menu
              className="flex h-10 w-full items-center justify-center outline-hidden ring-sidebar-ring ring-inset focus-visible:ring-2"
            >
              <span
                className="flex size-6 shrink-0 items-center justify-center bg-sidebar-primary text-xs font-medium text-sidebar-primary-foreground uppercase"
                aria-hidden
              >
                {user.email.slice(0, 1).toUpperCase()}
              </span>
            </button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="right">{user.email}</TooltipContent>
      </Tooltip>
      {/* As wide as the email needs, not the rail button's width; a very long one truncates. */}
      <DropdownMenuContent side="right" align="end" className="w-auto max-w-80 min-w-56" {...focus.content}>
        <DropdownMenuLabel className="flex items-center gap-2 font-normal">
          <span className="min-w-0 truncate" title={user.email}>
            {user.email}
          </span>
          {user.role === "super" && (
            <span className="shrink-0 rounded-sm border px-1 text-[0.625rem] leading-4">
              {t("userMenu.superUser")}
            </span>
          )}
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>{t("userMenu.theme")}</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={theme}
          onValueChange={(value) => isTheme(value) && update({ theme: value })}
        >
          {themeChoices.map(({ value, icon: Icon }) => (
            <DropdownMenuRadioItem key={value} value={value}>
              <Icon />
              {t(`userMenu.themes.${value}`)}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            <LanguagesIcon />
            <span className="flex-1">{t("userMenu.language")}</span>
            <span className="text-xs text-muted-foreground">
              {language === "system" ? t("userMenu.systemLanguage") : languageNames[language]}
            </span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuRadioGroup
              value={language}
              onValueChange={(value) => isPreference(value) && update({ language: value })}
            >
              {languagePreferences.map((choice) => (
                // Language names are shown in their own language.
                <DropdownMenuRadioItem
                  key={choice}
                  value={choice}
                  lang={choice === "system" ? undefined : choice}
                >
                  {choice === "system" ? t("userMenu.systemLanguage") : languageNames[choice]}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onSelect={() => {
            if (isMobile) setOpenMobile(false)
            void navigate("/settings")
          }}
        >
          <SettingsIcon />
          {t("userMenu.settings")}
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={() =>
            logout.mutate(undefined, {
              onError: () =>
                showNotice({ content: () => ({ title: i18n.t("userMenu.signOutFailed"), lines: [] }) }),
            })
          }
        >
          <LogOutIcon />
          {t("userMenu.signOut")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

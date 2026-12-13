Pod::Spec.new do |s|
  s.name           = 'CoolerSsh'
  s.version        = '1.0.0'
  s.summary        = 'SSH client used by Cooler'
  s.description    = 'Connects to servers over SSH, runs commands and streams their output.'
  s.license        = 'AGPL-3.0'
  s.author         = 'Cooler'
  s.homepage       = 'https://getcooler.app'
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.source_files = '**/*.{h,m,swift}'
  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }

  # pinned on purpose: citadel 0.12 swapped its swift-nio-ssh dependency for an
  # unrelated fork and requires ios 17, see modules/cooler-ssh/README.md
  spm_dependency(s,
    url: 'https://github.com/orlandos-nl/Citadel.git',
    requirement: { kind: 'exactVersion', version: '0.11.1' },
    products: ['Citadel']
  )
end
